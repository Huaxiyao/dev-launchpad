/**
 * test/helpers/fixtures.js — 测试夹具
 *
 * 放在 test/helpers/ 而非 test/ 根目录：
 * 本机 node --test 会把 test/ 下所有 .js 当测试文件执行，
 * 辅助模块放在那里会导致测试进程挂起。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';

/**
 * 创建一次性临时沙箱目录（测试完全在系统临时目录内进行，不触碰真实工作区）。
 * @returns {{root: string, dir: (name?: string) => string, cleanup: () => void}}
 */
export function makeSandbox(prefix = 'launchpad-test-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    root,
    dir(name = '.') {
      const target = path.join(root, name);
      fs.mkdirSync(target, { recursive: true });
      return target;
    },
    file(name, content = '') {
      const target = path.join(root, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
      return target;
    },
    cleanup() {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch { /* Windows 上偶发 EBUSY，忽略 */ }
    },
  };
}

/**
 * 申请一个当前空闲的端口（绑定后立即释放）。
 * @returns {Promise<number>}
 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * 启动一个临时的 HTTP 服务（用于健康检查测试）。
 * @param {{body?: string, status?: number}} [options]
 * @returns {Promise<{port: number, url: string, close: () => Promise<void>}>}
 */
export function startTempHttpServer(options = {}) {
  const status = options.status ?? 200;
  const body = options.body ?? 'ok';
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(body);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        url: `http://127.0.0.1:${port}/`,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

/**
 * 轮询等待条件成立。
 * @param {() => boolean|Promise<boolean>} predicate
 * @param {{timeoutMs?: number, intervalMs?: number, label?: string}} [options]
 */
export async function waitFor(predicate, options = {}) {
  const timeoutMs = options.timeoutMs ?? 4000;
  const intervalMs = options.intervalMs ?? 25;
  const label = options.label ?? '条件';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
}

/**
 * 构造一条用于测试的合法服务定义（参数不含任何 shell 元字符）。
 */
export function makeDefinition(overrides = {}) {
  return {
    id: 'demo',
    name: '演示服务',
    command: 'node',
    args: ['-e', 'setInterval(function(){},60000)'],
    cwd: '.',
    port: 8790,
    healthPath: '/',
    openPath: '/',
    env: {},
    description: '测试用常驻进程',
    ...overrides,
  };
}

/**
 * 发起一次 HTTP 请求并解析 JSON 响应。
 *
 * 刻意不用全局 fetch：undici 实现了 WHATWG 的"禁用端口"黑名单
 * （19/22/25/53/69/…），随机端口偶尔命中后会直接抛 `Error: bad port`，
 * 导致测试随机失败。原生 http.request 不受该限制。
 *
 * @param {string} base 例如 http://127.0.0.1:8790
 * @param {string} method
 * @param {string} urlPath
 * @param {unknown} [body] 对象会被序列化为 JSON；字符串原样发送
 * @returns {Promise<{status: number, json: any, headers: object, text: string}>}
 */
export function httpRequest(base, method, urlPath, body) {
  const url = new URL(urlPath, base);
  const payload = body === undefined || body === null
    ? null
    : (typeof body === 'string' ? body : JSON.stringify(body));

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(text); } catch { /* 非 JSON */ }
          resolve({ status: res.statusCode, json, headers: res.headers, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * 收集 SSE 事件，便于断言。
 * @param {import('node:http').ServerResponse} res
 * @returns {{logs: object[], raw: () => string, waitForLog: (n: number) => Promise<object[]>}}
 */
export function collectSse(res) {
  const logs = [];
  let buffer = '';
  res.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of frame.split('\n')) {
        if (line.startsWith('data: ')) {
          try { logs.push(JSON.parse(line.slice(6))); } catch { /* ignore */ }
        }
      }
    }
  });
  return {
    logs,
    raw: () => buffer,
    waitForLog: async (n, timeoutMs = 3000) => {
      await waitFor(() => logs.length >= n, { timeoutMs, label: `收到 ${n} 条 SSE 日志` });
      return logs;
    },
  };
}
