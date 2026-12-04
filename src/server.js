/**
 * server.js — 总控台进程入口
 *
 * 职责：
 *   1. 装配 LogBus / ServiceManager / SseHub / API
 *   2. 仅绑定 127.0.0.1 提供静态页面与 API
 *   3. 注册退出信号，优雅回收全部受管子进程（避免孤儿进程残留）
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LogBus } from './log-bus.js';
import { ServiceManager } from './service-manager.js';
import { SseHub } from './sse.js';
import { createApi, openInBrowser } from './api.js';
import {
  APP_DIR,
  DEFAULT_PORT,
  FALLBACK_PORTS,
  resolveWorkspaceRoot,
  getServicesFile,
  loadServices,
  saveServices,
} from './config.js';
import { validateServiceDefinition } from './security.js';

const PUBLIC_DIR = path.join(APP_DIR, 'public');
const HOST = '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function parseArgs(argv) {
  const out = { port: Number(process.env.PORT) || DEFAULT_PORT, open: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' || arg === '-p') {
      out.port = Number(argv[i + 1]) || out.port;
      i += 1;
    } else if (arg.startsWith('--port=')) {
      out.port = Number(arg.slice(7)) || out.port;
    } else if (arg === '--no-open') {
      out.open = false;
    }
  }
  return out;
}

/** 静态文件服务，防目录穿越 */
async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = path.resolve(PUBLIC_DIR, `.${rel}`);
  if (!target.startsWith(path.resolve(PUBLIC_DIR))) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  try {
    const data = await fs.promises.readFile(target);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

export async function createServer(options = {}) {
  const workspaceRoot = options.workspaceRoot || resolveWorkspaceRoot();
  const logBus = new LogBus({ capacity: 2000 });
  const serviceManager = new ServiceManager({ logBus, workspaceRoot });
  const sseHub = new SseHub({ logBus });

  // --- 注册服务定义（持久化文件优先，回退默认） ---
  const servicesFile = options.servicesFile || getServicesFile();
  const rawServices = options.services || loadServices(servicesFile);
  const validDefinitions = [];
  for (const raw of rawServices) {
    const validated = validateServiceDefinition(raw, { workspaceRoot });
    if (validated.ok) {
      serviceManager.register(validated.value);
      validDefinitions.push(validated.value);
    } else {
      logBus.push({
        serviceId: 'system',
        stream: 'system',
        level: 'error',
        text: `服务定义 "${raw?.id ?? '?'}" 校验失败，已跳过：${validated.errors.join('；')}`,
      });
    }
  }

  const api = createApi({
    serviceManager,
    logBus,
    sseHub,
    workspaceRoot,
    onShutdown: options.onShutdown,
    onServicesChanged: (defs) => {
      saveServices(defs.map((d) => ({
        id: d.id,
        name: d.name,
        command: d.command,
        args: d.args,
        cwd: d.cwd,
        port: d.port,
        healthPath: d.healthPath,
        openPath: d.openPath,
        env: d.env,
        description: d.description,
      })), servicesFile);
    },
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${HOST}`);
    if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
      await api.handleRequest(req, res);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    await serveStatic(req, res, url.pathname);
  });

  server.keepAliveTimeout = 5000;

  return {
    server,
    logBus,
    serviceManager,
    sseHub,
    api,
    workspaceRoot,
    validDefinitions,
  };
}

/**
 * 依次尝试候选端口，返回实际监听的端口。
 */
function listenWithFallback(server, candidates) {
  return new Promise((resolve, reject) => {
    let index = 0;
    const attempt = () => {
      if (index >= candidates.length) {
        reject(new Error(`所有候选端口均不可用：${candidates.join(', ')}`));
        return;
      }
      const port = candidates[index];
      index += 1;
      const onError = (err) => {
        server.removeListener('listening', onListening);
        if (err.code === 'EACCES' || err.code === 'EADDRINUSE') {
          console.warn(`  ! 端口 ${port} 不可用（${err.code}），尝试下一个…`);
          attempt();
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, HOST);
    };
    attempt();
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // --- 优雅退出：回收全部受管子进程 ---
  let shuttingDown = false;
  let ctx = null;

  const shutdown = async (reason) => {
    if (shuttingDown || !ctx) return;
    shuttingDown = true;
    console.log(`\n  正在停止受管服务（${reason}）…`);
    try {
      const count = await ctx.serviceManager.stopAll();
      console.log(`  ✔ 已回收 ${count} 个受管进程，无孤儿残留。`);
    } catch (err) {
      console.error(`  ! 停止过程中出错：${err.message}`);
    }
    ctx.sseHub.closeAll();
    // 强制断开残留的 keep-alive 连接，否则 server.close 的回调不会触发
    ctx.server.closeAllConnections?.();
    await new Promise((resolve) => ctx.server.close(resolve));
    // 给在途的异步任务一个收尾窗口，避免与进程退出竞态
    await new Promise((resolve) => setTimeout(resolve, 150));
    process.exit(0);
  };

  ctx = await createServer({ onShutdown: shutdown });
  const { server, serviceManager, sseHub, logBus } = ctx;

  const candidates = [args.port, ...FALLBACK_PORTS.filter((p) => p !== args.port)];
  let boundPort = 0;
  try {
    boundPort = await listenWithFallback(server, candidates);
  } catch (err) {
    console.error(`✖ 总控台启动失败：${err.message}`);
    process.exit(1);
  }

  const url = `http://${HOST}:${boundPort}/`;
  console.log('');
  console.log('  ╭──────────────────────────────────────────────╮');
  console.log('  │   Dev Launchpad · 本地项目总控启动台          │');
  console.log('  ╰──────────────────────────────────────────────╯');
  console.log(`     控制台   ${url}`);
  console.log(`     工作区   ${ctx.workspaceRoot}`);
  console.log(`     已纳管   ${ctx.validDefinitions.length} 个服务`);
  console.log('     停止方式 Ctrl+C（将自动回收全部子进程）');
  console.log('');

  logBus.push({
    serviceId: 'system',
    stream: 'system',
    level: 'system',
    text: `总控台已启动 → ${url}（工作区：${ctx.workspaceRoot}）`,
  });

  if (args.open) {
    // 稍等一拍，让服务先把监听端口准备好
    setTimeout(() => { openInBrowser(url); }, 400);
  }

  // --- 优雅退出：回收全部受管子进程 ---
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('SIGBREAK', () => { shutdown('SIGBREAK'); });

  // 兜底：进程即将退出时同步强杀，防止孤儿残留
  process.on('exit', () => {
    try {
      serviceManager.killAllSync();
    } catch { /* noop */ }
  });
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
