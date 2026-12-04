/**
 * api.js — REST 路由分发与请求边界
 *
 * 所有错误响应统一为 JSON：{ error: <code>, message?: <human readable>, details?: [] }
 * 路由表见 DESIGN.md §5.3。
 */

import { spawn } from 'node:child_process';
import { validateServiceDefinition, localUrl } from './security.js';

const MAX_BODY_BYTES = 64 * 1024;

/**
 * 读取并解析 JSON 请求体。
 * @returns {Promise<{ok: true, value: any} | {ok: false, status: number, error: string}>}
 */
export function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let overflow = false;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // 超限：停止累积但继续把数据读完。
        // 若在此刻 destroy 请求，客户端会收到 ECONNRESET 而拿不到 413 响应。
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (overflow) {
        resolve({ ok: false, status: 413, error: '请求体过大（上限 64KB）' });
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') {
        resolve({ ok: true, value: {} });
        return;
      }
      try {
        resolve({ ok: true, value: JSON.parse(text) });
      } catch {
        resolve({ ok: false, status: 400, error: '请求体不是合法 JSON' });
      }
    });

    req.on('error', () => {
      if (overflow) {
        resolve({ ok: false, status: 413, error: '请求体过大（上限 64KB）' });
        return;
      }
      resolve({ ok: false, status: 400, error: '请求体读取失败' });
    });
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, error, message, details) {
  const payload = { error };
  if (message) payload.message = message;
  if (details) payload.details = details;
  sendJson(res, status, payload);
}

/**
 * 用系统默认浏览器打开 URL。
 * 使用 spawn 参数数组 + shell:false，URL 不经 shell 解析。
 * @param {string} url
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export function openInBrowser(url) {
  return new Promise((resolve) => {
    let command;
    let args;
    if (process.platform === 'win32') {
      command = 'explorer.exe';
      args = [url];
    } else if (process.platform === 'darwin') {
      command = 'open';
      args = [url];
    } else {
      command = 'xdg-open';
      args = [url];
    }
    try {
      const child = spawn(command, args, { shell: false, windowsHide: true, stdio: 'ignore' });
      child.on('error', (err) => resolve({ ok: false, error: err.message }));
      child.on('exit', (code) => {
        // explorer.exe 在 URL 已存在时也可能返回非 0，视为"已尝试打开"
        resolve(code === 0 ? { ok: true } : { ok: false, error: `打开失败（exit=${code}）` });
      });
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

/**
 * 创建 API 路由处理器。
 *
 * @param {{serviceManager: object, logBus: object, sseHub: object, workspaceRoot: string, onServicesChanged: Function}} deps
 */
export function createApi(deps) {
  const { serviceManager, logBus, sseHub, workspaceRoot } = deps;

  /** 当前已注册的定义（含运行时补全的 cwd 等） */
  const definitions = new Map();
  for (const state of serviceManager.getAllStates()) {
    definitions.set(state.id, toDefinition(state));
  }

  function toDefinition(state) {
    return {
      id: state.id,
      name: state.name,
      command: state.command,
      args: state.args,
      // 统一使用相对工作区根的路径：validated.value 里是绝对路径，
      // serviceManager.getState() 里已经是相对路径，两种来源都要落到相对路径。
      cwd: state.cwdRelative || state.cwd || '.',
      port: state.port,
      healthPath: state.healthPath,
      openPath: state.openPath,
      env: state.env || {},
      description: state.description || '',
    };
  }

  /** 重新校验并注册一个定义；失败时返回错误列表 */
  function applyDefinition(raw) {
    const result = validateServiceDefinition(raw, { workspaceRoot });
    if (!result.ok) {
      return { ok: false, errors: result.errors };
    }
    const def = result.value;
    // 注册给运行时的是**绝对路径** cwd（spawn 需要），存表的是相对路径（展示/持久化）
    serviceManager.register(def);
    definitions.set(def.id, toDefinition(def));
    return { ok: true, definition: definitions.get(def.id) };
  }

  const routes = [
    // ---------- 状态 ----------
    {
      method: 'GET',
      pattern: /^\/api\/state$/,
      handler: (req, res) => {
        sendJson(res, 200, {
          workspaceRoot,
          services: serviceManager.getAllStates(),
          sseClients: sseHub.clientCount,
          uptimeMs: Math.round(process.uptime() * 1000),
        });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/services$/,
      handler: (req, res) => {
        sendJson(res, 200, { services: serviceManager.getAllStates() });
      },
    },

    // ---------- 增删改 ----------
    {
      method: 'POST',
      pattern: /^\/api\/services$/,
      handler: async (req, res) => {
        const body = await readJsonBody(req);
        if (!body.ok) return sendError(res, body.status, 'invalid_body', body.error);
        const applied = applyDefinition(body.value);
        if (!applied.ok) {
          return sendError(res, 400, 'invalid_definition', '服务定义校验失败', applied.errors);
        }
        deps.onServicesChanged?.([...definitions.values()]);
        sendJson(res, 201, { service: serviceManager.getState(applied.definition.id) });
      },
    },
    {
      method: 'PUT',
      pattern: /^\/api\/services\/([A-Za-z0-9_-]+)$/,
      handler: async (req, res, params) => {
        const id = params[0];
        const body = await readJsonBody(req);
        if (!body.ok) return sendError(res, body.status, 'invalid_body', body.error);
        const merged = { ...(definitions.get(id) || {}), ...body.value, id };
        const applied = applyDefinition(merged);
        if (!applied.ok) {
          return sendError(res, 400, 'invalid_definition', '服务定义校验失败', applied.errors);
        }
        deps.onServicesChanged?.([...definitions.values()]);
        sendJson(res, 200, { service: serviceManager.getState(applied.definition.id) });
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/api\/services\/([A-Za-z0-9_-]+)$/,
      handler: async (req, res, params) => {
        const id = params[0];
        if (!definitions.has(id)) {
          return sendError(res, 404, 'service_not_found', `未找到服务：${id}`);
        }
        await serviceManager.remove(id);
        definitions.delete(id);
        deps.onServicesChanged?.([...definitions.values()]);
        sendJson(res, 200, { ok: true, id });
      },
    },

    // ---------- 生命周期 ----------
    {
      method: 'POST',
      pattern: /^\/api\/services\/([A-Za-z0-9_-]+)\/start$/,
      handler: async (req, res, params) => {
        const id = params[0];
        if (!definitions.has(id)) {
          return sendError(res, 404, 'service_not_found', `未找到服务：${id}`);
        }
        const body = await readJsonBody(req).catch(() => ({ ok: true, value: {} }));
        const force = Boolean(body.ok && body.value && body.value.force);
        const result = await serviceManager.start(id, { force });
        if (!result.ok) {
          const status = result.code === 'already_running' ? 409
            : result.code === 'port_in_use' || result.code === 'port_restricted' ? 409
              : result.code === 'service_not_found' ? 404 : 400;
          return sendError(res, status, result.code || 'start_failed', result.error);
        }
        sendJson(res, 200, { ok: true, service: serviceManager.getState(id) });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/services\/([A-Za-z0-9_-]+)\/stop$/,
      handler: async (req, res, params) => {
        const id = params[0];
        if (!definitions.has(id)) {
          return sendError(res, 404, 'service_not_found', `未找到服务：${id}`);
        }
        const result = await serviceManager.stop(id);
        if (!result.ok) return sendError(res, 404, result.code || 'stop_failed', result.error);
        sendJson(res, 200, { ok: true, service: serviceManager.getState(id) });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/services\/([A-Za-z0-9_-]+)\/restart$/,
      handler: async (req, res, params) => {
        const id = params[0];
        if (!definitions.has(id)) {
          return sendError(res, 404, 'service_not_found', `未找到服务：${id}`);
        }
        const body = await readJsonBody(req).catch(() => ({ ok: true, value: {} }));
        const force = Boolean(body.ok && body.value && body.value.force);
        const result = await serviceManager.restart(id, { force });
        if (!result.ok) {
          const status = result.code === 'port_in_use' || result.code === 'port_restricted' ? 409
            : result.code === 'service_not_found' ? 404 : 400;
          return sendError(res, status, result.code || 'restart_failed', result.error);
        }
        sendJson(res, 200, { ok: true, service: serviceManager.getState(id) });
      },
    },

    // ---------- 巡检 ----------
    {
      method: 'GET',
      pattern: /^\/api\/services\/([A-Za-z0-9_-]+)\/inspect$/,
      handler: async (req, res, params) => {
        const id = params[0];
        if (!definitions.has(id)) {
          return sendError(res, 404, 'service_not_found', `未找到服务：${id}`);
        }
        const result = await serviceManager.inspect(id);
        if (!result.ok) return sendError(res, 404, result.code || 'inspect_failed', result.error);
        sendJson(res, 200, { ...result, service: serviceManager.getState(id) });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/inspect-all$/,
      handler: async (req, res) => {
        const results = await serviceManager.inspectAll();
        sendJson(res, 200, { services: serviceManager.getAllStates() });
      },
    },

    // ---------- 打开浏览器 ----------
    {
      method: 'POST',
      pattern: /^\/api\/services\/([A-Za-z0-9_-]+)\/open$/,
      handler: async (req, res, params) => {
        const id = params[0];
        const state = serviceManager.getState(id);
        if (!state) return sendError(res, 404, 'service_not_found', `未找到服务：${id}`);
        const url = localUrl(state.port, encodeURI(state.openPath || '/'));
        const result = await openInBrowser(url);
        if (!result.ok) return sendError(res, 500, 'open_failed', result.error);
        sendJson(res, 200, { ok: true, url });
      },
    },

    // ---------- 日志 ----------
    {
      method: 'GET',
      pattern: /^\/api\/logs$/,
      handler: (req, res, params, url) => {
        const serviceId = url.searchParams.get('serviceId') || 'all';
        const limit = Number(url.searchParams.get('limit')) || 300;
        sendJson(res, 200, { logs: logBus.history({ serviceId, limit }) });
      },
    },

    // ---------- 退出总控台 ----------
    {
      method: 'POST',
      pattern: /^\/api\/shutdown$/,
      handler: (req, res) => {
        if (!deps.onShutdown) {
          return sendError(res, 503, 'shutdown_unavailable', '当前实例未启用退出接口');
        }
        // 先回响应，再异步退出，避免客户端收到连接重置
        sendJson(res, 202, { ok: true, message: '正在退出，受管进程将被回收' });
        setTimeout(() => { deps.onShutdown('API'); }, 150);
      },
    },

    // ---------- SSE ----------
    {
      method: 'GET',
      pattern: /^\/api\/events$/,
      handler: (req, res, params, url) => {
        const serviceId = url.searchParams.get('serviceId') || 'all';
        sseHub.handle(req, res, { serviceId });
      },
    },
  ];

  /**
   * 分发请求。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;

    if (pathname === '/api' || pathname === '/api/') {
      return sendJson(res, 200, {
        name: 'dev-launchpad',
        endpoints: [
          'GET  /api/state',
          'GET  /api/services',
          'POST /api/services',
          'PUT  /api/services/:id',
          'DELETE /api/services/:id',
          'POST /api/services/:id/start',
          'POST /api/services/:id/stop',
          'POST /api/services/:id/restart',
          'GET  /api/services/:id/inspect',
          'POST /api/services/:id/open',
          'POST /api/inspect-all',
          'GET  /api/logs',
          'GET  /api/events (SSE)',
        ],
      });
    }

    for (const route of routes) {
      if (route.method !== req.method) continue;
      const match = route.pattern.exec(pathname);
      if (!match) continue;
      try {
        await route.handler(req, res, match.slice(1), url);
      } catch (err) {
        if (!res.headersSent) {
          sendError(res, 500, 'internal_error', err.message);
        } else {
          try { res.end(); } catch { /* noop */ }
        }
      }
      return;
    }

    // 方法不匹配但路径已知 → 405
    const pathExists = routes.some((route) => route.pattern.test(pathname));
    if (pathExists) {
      return sendError(res, 405, 'method_not_allowed', `不支持的方法：${req.method}`);
    }
    sendError(res, 404, 'not_found', `未知接口：${pathname}`);
  }

  return {
    handleRequest,
    getDefinitions: () => [...definitions.values()],
    setDefinitions: (list) => {
      definitions.clear();
      for (const item of list) {
        definitions.set(item.id, item);
      }
    },
  };
}
