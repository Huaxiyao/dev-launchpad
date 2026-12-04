/**
 * port.js — 端口占用探测与 HTTP 健康探活
 *
 * 端口状态判定顺序（见 DESIGN.md §6.1）：
 *   1) 尝试 connect —— 成功说明已有监听者 → occupied
 *   2) 尝试 bind   —— 成功 → free；EACCES → restricted（Windows 系统保留段）
 */

import net from 'node:net';
import http from 'node:http';

const HOST = '127.0.0.1';
const CONNECT_TIMEOUT_MS = 800;
const BIND_TIMEOUT_MS = 800;

/**
 * 探测端口是否已有监听者 —— **纯 connect，无副作用**。
 *
 * 重要：这里刻意不做 bind 探测。bind 成功后再 close 会让端口进入 TIME_WAIT，
 * 紧接着启动的服务进程 listen 同一端口可能收到 EADDRINUSE，
 * 导致"探测行为干扰被测服务"。轮询/巡检一律使用本函数。
 *
 * @param {number} port
 * @param {{host?: string, timeoutMs?: number}} [options]
 * @returns {Promise<{port: number, status: 'free'|'occupied'|'restricted'|'invalid'|'unknown', detail: string}>}
 */
export function probePort(port, options = {}) {
  const host = options.host || HOST;
  const timeoutMs = options.timeoutMs || CONNECT_TIMEOUT_MS;

  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolve({ port, status: 'invalid', detail: '端口号非法' });
      return;
    }

    let settled = false;
    const finish = (status, detail) => {
      if (settled) return;
      settled = true;
      resolve({ port, status, detail });
    };

    const socket = net.connect({ host, port });
    let connected = false;

    const timer = setTimeout(() => {
      if (!connected) {
        socket.destroy();
        finish('unknown', `端口 ${port} 探测超时`);
      }
    }, timeoutMs);

    socket.once('connect', () => {
      connected = true;
      clearTimeout(timer);
      socket.destroy();
      finish('occupied', `端口 ${port} 已被占用`);
    });

    socket.once('error', (err) => {
      clearTimeout(timer);
      if (connected) return;
      socket.destroy();
      if (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET') {
        // 没有监听者
        finish('free', `端口 ${port} 空闲`);
      } else if (err.code === 'EACCES') {
        // 少数系统上连到保留段会直接 EACCES
        finish('restricted', `端口 ${port} 被系统保留（不可连接）`);
      } else {
        finish('unknown', `端口探测失败：${err.code || err.message}`);
      }
    });
  });
}

/**
 * 探测端口能否被绑定（用于识别 Windows 系统保留端口段）。
 *
 * **有副作用**：bind 成功后立即 close，端口会短暂进入 TIME_WAIT。
 * 因此只在"即将启动服务前"或"用户主动检查"时调用，不要放在轮询路径里。
 *
 * @param {number} port
 * @param {{host?: string, timeoutMs?: number}} [options]
 * @returns {Promise<{port: number, status: 'free'|'restricted'|'occupied'|'unknown', detail: string}>}
 */
export function probePortBindable(port, options = {}) {
  const host = options.host || HOST;
  const timeoutMs = options.timeoutMs || BIND_TIMEOUT_MS;

  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolve({ port, status: 'unknown', detail: '端口号非法' });
      return;
    }

    let settled = false;
    const server = net.createServer();
    // 记录已接受的连接：close() 在仍有连接时不会回调，会把探测永久卡住
    const sockets = new Set();
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });

    const finish = (status, detail) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      try { server.close(); } catch { /* 已关闭 */ }
      resolve({ port, status, detail });
    };

    const timer = setTimeout(() => {
      finish('unknown', '端口探测超时');
    }, timeoutMs);

    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        finish('occupied', `端口 ${port} 已被占用`);
      } else if (err.code === 'EACCES') {
        finish('restricted', `端口 ${port} 被系统保留（不可绑定）`);
      } else {
        finish('unknown', `端口探测失败：${err.code || err.message}`);
      }
    });

    server.once('listening', () => {
      finish('free', `端口 ${port} 可绑定`);
    });

    server.listen({ host, port, exclusive: true });
  });
}

/**
 * HTTP 健康探活。
 * @param {{port: number, path?: string, timeoutMs?: number}} target
 * @returns {Promise<{ok: boolean, status: number|null, latencyMs: number, error: string|null, checkedAt: number}>}
 */
export function checkHealth(target) {
  const port = target.port;
  const urlPath = target.path && target.path.startsWith('/') ? target.path : '/';
  const timeoutMs = target.timeoutMs || 2000;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolve({ ok: false, status: null, latencyMs: 0, error: '端口号非法', checkedAt: Date.now() });
      return;
    }

    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, latencyMs: Date.now() - startedAt, checkedAt: Date.now() });
    };

    const req = http.request(
      {
        host: HOST,
        port,
        path: urlPath,
        method: 'GET',
        timeout: timeoutMs,
        headers: { 'user-agent': 'dev-launchpad/health', connection: 'close' },
      },
      (res) => {
        // 消费并丢弃响应体，避免 keep-alive 悬挂
        res.resume();
        res.on('end', () => {
          const ok = res.statusCode >= 200 && res.statusCode < 400;
          done({ ok, status: res.statusCode, error: ok ? null : `HTTP ${res.statusCode}` });
        });
        res.on('error', () => done({ ok: false, status: res.statusCode ?? null, error: '响应读取失败' }));
      },
    );

    req.on('timeout', () => {
      req.destroy();
      done({ ok: false, status: null, error: `健康检查超时（${timeoutMs}ms）` });
    });

    req.on('error', (err) => {
      done({ ok: false, status: null, error: err.code === 'ECONNREFUSED' ? '服务未监听该端口' : err.message });
    });

    req.end();
  });
}

/**
 * 端口状态的中文短标签，供前端直接展示。
 */
export const PORT_STATE_LABEL = Object.freeze({
  free: '空闲',
  occupied: '已占用',
  restricted: '系统保留',
  invalid: '端口非法',
  unknown: '未知',
});
