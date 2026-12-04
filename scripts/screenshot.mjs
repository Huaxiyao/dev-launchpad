/**
 * scripts/screenshot.mjs — 无头浏览器视觉检查管线
 *
 * 流程：
 *   1. 用临时 services.json 拉起一个独立总控台实例（不污染真实配置）
 *   2. 通过 API 注入演示服务（正常 / 崩溃 / 日志流），让界面呈现真实状态
 *   3. 用系统 Chrome + CDP 在「双分辨率 × 暗/亮双主题」下截图
 *   4. 收集 console error / pageerror / 资源失败 / HTTP≥400 / 横向溢出
 *   5. 输出 JSON 报告 + 控制台摘要
 *
 * 用法：
 *   node scripts/screenshot.mjs [轮次标签]
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(HERE, '..');
const WORKSPACE = path.resolve(APP_DIR, '..');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'tablet', width: 768, height: 1024 },
];

const THEMES = ['dark', 'light'];

const ROUND = process.argv[2] || 'r1';
const OUT_DIR = path.join(APP_DIR, '.shots', ROUND);

/* ============================================================
   小工具
   ============================================================ */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) { await res.text(); return true; }
    } catch { /* 尚未就绪 */ }
    await sleep(150);
  }
  throw new Error(`等待服务就绪超时：${url}`);
}

/* ============================================================
   极简 CDP 客户端（Node 22+ 内置 WebSocket，无需第三方依赖）
   ============================================================ */
class CdpClient {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
        return;
      }
      const key = `${msg.sessionId || ''}:${msg.method}`;
      for (const handler of this.listeners.get(key) || []) handler(msg.params);
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 20000);
    });
  }

  on(method, handler, sessionId = '') {
    const key = `${sessionId}:${method}`;
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push(handler);
  }

  close() {
    try { this.ws?.close(); } catch { /* noop */ }
  }
}

/* ============================================================
   主流程
   ============================================================ */
async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const chromePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
  if (!chromePath) throw new Error('未找到 Chrome/Edge 可执行文件');

  const port = await freePort();
  const tmpServices = path.join(os.tmpdir(), `launchpad-shot-${Date.now()}.json`);
  const chromeProfile = path.join(os.tmpdir(), `launchpad-chrome-${Date.now()}`);
  const debugPort = await freePort();

  // ---- 演示服务定义（先算端口、先落盘，再启动总控台） ----
  // mini-http 必须监听定义里的那个端口，健康巡检才能点亮绿灯
  const miniPort = await freePort();
  const echoPort = await freePort();
  const demoDefs = [
    {
      id: 'mini-http', name: 'Mini HTTP 探针', command: 'node',
      args: ['test/fixtures/mini-http.mjs'], cwd: 'dev-launchpad', port: miniPort,
      healthPath: '/', openPath: '/', env: { MINI_PORT: String(miniPort) },
      description: '最小 HTTP 服务，用于演示健康绿灯',
    },
    {
      id: 'echo-log', name: '日志流演示', command: 'node',
      args: ['test/fixtures/echo-log.mjs'], cwd: 'dev-launchpad', port: echoPort,
      healthPath: '/', openPath: '/', env: { ECHO_LINES: '30', ECHO_NAME: 'worker', ECHO_PORT: String(echoPort) },
      description: '持续输出 stdout / stderr，用于演示实时日志面板',
    },
    {
      id: 'crash-once', name: '崩溃演示服务', command: 'node',
      args: ['test/fixtures/crash-once.mjs'], cwd: 'dev-launchpad', port: await freePort(),
      healthPath: '/', openPath: '/', env: {},
      description: '启动后立即崩溃退出，用于演示红灯与错误高亮',
    },
  ];
  fs.writeFileSync(tmpServices, JSON.stringify(demoDefs, null, 2), 'utf8');

  // ---- 启动总控台实例 ----
  const launchpad = spawn(process.execPath, [path.join(APP_DIR, 'src', 'server.js'), '--no-open', '--port', String(port)], {
    cwd: APP_DIR,
    env: { ...process.env, DEV_LAUNCHPAD_SERVICES_FILE: tmpServices, DEV_LAUNCHPAD_WORKSPACE: WORKSPACE },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const launchpadLog = [];
  launchpad.stdout.on('data', (d) => launchpadLog.push(d.toString()));
  launchpad.stderr.on('data', (d) => launchpadLog.push(d.toString()));

  const base = `http://127.0.0.1:${port}`;
  const report = { round: ROUND, base, viewports: [], consoleErrors: [], pageErrors: [], failedRequests: [], httpErrors: [], overflow: [] };

  let chrome = null;
  let cdp = null;

  try {
    await waitForHttp(`${base}/api/state`);

    // ---- 注入演示服务 ----
    // 三个走配置文件（验证从 services.json 加载），一个走 API（验证页面新增路径）
    // API 新增（覆盖"页面新增服务"路径）
    const apiDef = {
      id: 'offline', name: '离线服务（未启动）', command: 'node',
      args: ['server/index.js'], cwd: 'model-arena', port: await freePort(),
      healthPath: '/', openPath: '/', env: {},
      description: '尚未启动的服务，用于演示待启动状态',
    };
    const apiRes = await fetch(`${base}/api/services`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(apiDef),
    });
    if (!apiRes.ok) throw new Error(`API 注入服务失败: ${apiRes.status} ${await apiRes.text()}`);

    // 启动服务以产生日志、绿灯与红灯
    for (const id of ['mini-http', 'echo-log', 'crash-once']) {
      const res = await fetch(`${base}/api/services/${id}/start`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const body = await res.text();
      if (!res.ok) console.warn(`  ! 启动 ${id} 失败：${res.status} ${body}`);
    }
    await sleep(3500); // 等待日志流入与状态稳定

    // ---- 启动 Chrome ----
    chrome = spawn(chromePath, [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${chromeProfile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--hide-scrollbars',
      '--window-size=1440,900',
      'about:blank',
    ], { stdio: 'ignore', windowsHide: true });

    let version = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
        version = await res.json();
        break;
      } catch { await sleep(200); }
    }
    if (!version) throw new Error('Chrome 调试端口未就绪');

    cdp = new CdpClient(version.webSocketDebuggerUrl);
    await cdp.connect();

    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        report.consoleErrors.push({
          text: (params.args || []).map((a) => a.value ?? a.description ?? '').join(' '),
        });
      }
    }, sessionId);
    cdp.on('Runtime.exceptionThrown', (params) => {
      report.pageErrors.push(params.exceptionDetails?.text || 'unknown exception');
    }, sessionId);
    cdp.on('Network.loadingFailed', (params) => {
      report.failedRequests.push({ error: params.errorText, type: params.type });
    }, sessionId);
    cdp.on('Network.responseReceived', (params) => {
      if (params.response.status >= 400) {
        report.httpErrors.push({ url: params.response.url, status: params.response.status });
      }
    }, sessionId);

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);

    for (const vp of VIEWPORTS) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false,
      }, sessionId);

      for (const theme of THEMES) {
        await cdp.send('Page.navigate', { url: base }, sessionId);
        await sleep(1400); // 等待首屏渲染 + SSE 建连 + 状态拉取

        await cdp.send('Runtime.evaluate', {
          expression: `localStorage.setItem('launchpad-theme', '${theme}');
                       document.documentElement.setAttribute('data-theme', '${theme}');
                       window.dispatchEvent(new Event('resize'));`,
        }, sessionId);
        await sleep(700);

        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
        const file = path.join(OUT_DIR, `${vp.name}-${theme}.png`);
        fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));

        // 溢出检测 + 关键元素存在性检查
        const probe = await cdp.send('Runtime.evaluate', {
          returnByValue: true,
          awaitPromise: true,
          expression: `(async () => {
            const de = document.documentElement;
            const over = [];
            for (const el of document.querySelectorAll('body *')) {
              if (el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflowX === 'visible') {
                over.push(el.className || el.tagName);
              }
            }
            let apiLogs = -1;
            try {
              const r = await fetch('/api/logs?limit=300');
              apiLogs = (await r.json()).logs.length;
            } catch (e) { apiLogs = -2; }
            return {
              pageOverflow: de.scrollWidth - de.clientWidth,
              cards: document.querySelectorAll('.svc-card').length,
              logRows: document.querySelectorAll('.log-row').length,
              errorRows: document.querySelectorAll('.log-row--stderr').length,
              stateLogCount: window.__launchpad ? window.__launchpad.logs.length : -1,
              stats: window.__launchpad ? JSON.parse(JSON.stringify(window.__launchpad.stats)) : null,
              apiLogs,
              sseReadyState: window.__launchpad && window.__launchpad.eventSource ? window.__launchpad.eventSource.readyState : -1,
              scrollTop: document.getElementById('log-stream').scrollTop,
              scrollHeight: document.getElementById('log-stream').scrollHeight,
              clientHeight: document.getElementById('log-stream').clientHeight,
              theme: document.documentElement.getAttribute('data-theme'),
              overflowElements: over.slice(0, 8),
              drawerVisible: !document.getElementById('drawer').hidden,
            };
          })()`,
        }, sessionId);

        report.viewports.push({
          viewport: vp.name, theme, file,
          width: vp.width, height: vp.height,
          ...probe.result.value,
        });
      }
    }

    // ---- 抽屉（服务编辑表单）截图 ----
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    }, sessionId);
    await cdp.send('Page.navigate', { url: base }, sessionId);
    await sleep(1300);
    await cdp.send('Runtime.evaluate', {
      expression: `document.getElementById('btn-add').click()`,
    }, sessionId);
    await sleep(600);
    const drawerShot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(path.join(OUT_DIR, 'desktop-drawer.png'), Buffer.from(drawerShot.data, 'base64'));

  } finally {
    try { cdp?.close(); } catch { /* noop */ }
    try { chrome?.kill(); } catch { /* noop */ }
    await sleep(400);
    try { if (chrome && !chrome.killed) chrome.kill('SIGKILL'); } catch { /* noop */ }
    try { fs.rmSync(chromeProfile, { recursive: true, force: true }); } catch { /* EPERM，忽略 */ }
    try { fs.rmSync(tmpServices, { force: true }); } catch { /* noop */ }
    try { launchpad.kill(); } catch { /* noop */ }
  }

  fs.writeFileSync(path.join(OUT_DIR, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  // ---- 控制台摘要 ----
  console.log(`\n=== 截图轮次 ${ROUND} · 输出目录 ${OUT_DIR} ===`);
  for (const v of report.viewports) {
    console.log(`  ${v.viewport.padEnd(8)} ${v.theme.padEnd(6)} ${v.width}x${v.height}  卡片=${v.cards} 日志行=${v.logRows} 状态内=${v.stateLogCount} API=${v.apiLogs} SSE=${v.sseReadyState} stats=${JSON.stringify(v.stats)} 错误行=${v.errorRows} 主题=${v.theme} 溢出=${v.pageOverflow}px scrollTop=${v.scrollTop}/${v.scrollHeight}`);
  }
  console.log(`  console error: ${report.consoleErrors.length}`);
  console.log(`  page error   : ${report.pageErrors.length}`);
  console.log(`  失败请求     : ${report.failedRequests.length}`);
  console.log(`  HTTP>=400    : ${report.httpErrors.length}`);
  if (report.consoleErrors.length) console.log('  ', JSON.stringify(report.consoleErrors.slice(0, 5)));
  if (report.pageErrors.length) console.log('  ', JSON.stringify(report.pageErrors.slice(0, 5)));
  if (report.httpErrors.length) console.log('  ', JSON.stringify(report.httpErrors.slice(0, 5)));
  if (report.failedRequests.length) console.log('  ', JSON.stringify(report.failedRequests.slice(0, 5)));
  console.log('');
}

main().catch((err) => {
  console.error('截图流程失败：', err);
  process.exit(1);
});
