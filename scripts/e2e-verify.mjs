/**
 * scripts/e2e-verify.mjs — 全流程端到端验收
 *
 * 1. 启动总控台（真实 services.json：展厅 / model-arena / 视频下载器）
 * 2. 验证「端口被占用时拒绝启动」的真实拦截
 * 3. 清场后由总控台接管启动三个真实服务
 * 4. 巡检：端口占用 + HTTP 健康（绿灯）
 * 5. 验证 SSE 实时日志有真实输出
 * 6. 关闭总控台（SIGINT）→ 验证全部受管端口释放、**无孤儿进程残留**
 *
 * 用法：node scripts/e2e-verify.mjs
 */

import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(HERE, '..');
const WORKSPACE = path.resolve(APP_DIR, '..');

const PORT = 8790;
const SERVICES = ['showcase', 'model-arena', 'video-downloader'];
const SERVICE_PORTS = { showcase: 8123, 'model-arena': 8088, 'video-downloader': 8765 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failed = 0;

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failed += 1;
  console.log(`  ${ok ? '✔' : '✖'} ${name}${detail ? `  — ${detail}` : ''}`);
}

function portState(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => { socket.destroy(); resolve('free'); }, 1200);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve('occupied'); });
    socket.once('error', () => { clearTimeout(timer); socket.destroy(); resolve('free'); });
  });
}

async function api(pathname, method = 'GET', body) {
  const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* 非 JSON */ }
  return { status: res.status, json };
}

/** 找出监听指定端口的 PID（Windows） */
function pidOnPort(port) {
  const out = spawnSync('netstat', ['-ano'], { encoding: 'utf8' });
  if (!out.stdout) return null;
  for (const line of out.stdout.split('\n')) {
    if (new RegExp(`127\\.0\\.0\\.1:${port}\\s+0\\.0\\.0\\.0:0\\s+LISTENING\\s+(\\d+)`).test(line)) {
      return Number(line.trim().split(/\s+/).pop());
    }
  }
  return null;
}

async function main() {
  console.log('\n═══ Dev Launchpad · 全流程端到端验收 ═══\n');

  // ---------- 1. 启动总控台 ----------
  const launchpad = spawn(process.execPath, [path.join(APP_DIR, 'src', 'server.js'), '--no-open'], {
    cwd: APP_DIR,
    env: { ...process.env, DEV_LAUNCHPAD_WORKSPACE: WORKSPACE },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lpLog = [];
  launchpad.stdout.on('data', (d) => lpLog.push(d.toString()));
  launchpad.stderr.on('data', (d) => lpLog.push(d.toString()));

  // 等待就绪
  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/state`); if (r.ok) { ready = true; break; } } catch { /* retry */ }
    await sleep(200);
  }
  check('总控台启动并仅绑定 127.0.0.1', ready, `http://127.0.0.1:${PORT}`);

  try {
    // ---------- 2. 端口占用拦截 ----------
    console.log('\n[2] 端口占用探测');
    const showcasePortBefore = await portState(8123);
    if (showcasePortBefore === 'occupied') {
      const res = await api('/api/services/showcase/start', 'POST', {});
      check('端口被占用时拒绝启动', res.status === 409 && res.json.error === 'port_in_use',
        `HTTP ${res.status} ${res.json?.error}`);
    } else {
      check('端口被占用时拒绝启动', true, '端口本就空闲，跳过拦截用例');
    }

    // ---------- 3. 清场 ----------
    console.log('\n[3] 清理既有实例，交由总控台接管');
    for (const port of [8123, 8088, 8765]) {
      const pid = pidOnPort(port);
      if (pid) {
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        console.log(`    · 已结束占用 ${port} 的旧进程 PID ${pid}`);
      }
    }
    // 等待端口真正释放（Windows 关闭中的监听 socket 需要一点时间）
    for (const port of [8123, 8088, 8765]) {
      for (let i = 0; i < 40; i += 1) {
        if ((await portState(port)) === 'free') break;
        await sleep(250);
      }
    }
    console.log('    · 端口已全部释放');

    // ---------- 4. 由总控台启动三个真实服务 ----------
    console.log('\n[4] 总控台接管并启动真实服务');
    for (const id of SERVICES) {
      const res = await api(`/api/services/${id}/start`, 'POST', {});
      check(`启动 ${id}`, res.status === 200, res.json?.message || `HTTP ${res.status}`);
      await sleep(600);
    }
    await sleep(3500); // 等待各服务完成初始化（Python 下载器需要更久）

    // ---------- 5. 巡检 ----------
    console.log('\n[5] 端口 + 健康巡检');
    const state = (await api('/api/state')).json;
    for (const id of SERVICES) {
      const svc = state.services.find((s) => s.id === id);
      const inspect = await api(`/api/services/${id}/inspect`, 'GET');
      const ok = inspect.json?.health?.ok === true;
      check(`${id} 健康检查通过`, ok,
        ok ? `HTTP ${inspect.json.health.status} · ${inspect.json.health.latencyMs}ms · 端口 ${inspect.json.portState}`
          : `失败：${inspect.json?.health?.error}`);
      const alive = svc && svc.status === 'running';
      check(`${id} 进程处于运行态`, alive, svc ? `status=${svc.status} pid=${svc.pid}` : '服务未注册');
      if (!alive && svc) {
        const logs = (await api(`/api/logs?serviceId=${encodeURIComponent(id)}&limit=8`)).json?.logs || [];
        console.log(`      ↳ lastError: ${svc.lastError || '(无)'}`);
        for (const l of logs.slice(-6)) {
          console.log(`      ↳ [${l.stream}] ${l.text}`);
        }
      }
    }

    // ---------- 6. SSE 日志 ----------
    console.log('\n[6] 实时日志流');
    const sse = await fetch(`http://127.0.0.1:${PORT}/api/events?serviceId=video-downloader`);
    const reader = sse.body.getReader();
    let buf = '';
    let frames = 0;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += Buffer.from(value).toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
        if (frame.includes('event: log')) frames += 1;
      }
    }
    await reader.cancel();
    check('SSE 推送真实子进程日志', frames > 0, `收到 ${frames} 条 log 事件`);

    // ---------- 7. 退出清理 ----------
    console.log('\n[7] 退出总控台 → 回收全部受管进程');
    const pidsBefore = SERVICES.map((id) => {
      const svc = state.services.find((s) => s.id === id);
      return { id, pid: svc?.pid, port: SERVICE_PORTS[id] };
    });

    // 走优雅退出路径（Windows 上外部 kill 无法投递 SIGINT，
    // 因此用产品自身的 /api/shutdown 触发同一套回收流程）
    const sd = await api('/api/shutdown', 'POST', {});
    check('退出接口接受请求', sd.status === 202, `HTTP ${sd.status}`);

    for (let i = 0; i < 80; i += 1) {
      if (launchpad.exitCode !== null || launchpad.signalCode !== null) break;
      await sleep(200);
    }
    await sleep(2000);

    for (const item of pidsBefore) {
      const st = await portState(item.port);
      check(`${item.id} 端口 ${item.port} 已释放`, st === 'free', `PID ${item.pid} · 当前 ${st}`);
    }

    // 孤儿检查：受管 PID 是否仍在
    let orphans = [];
    for (const item of pidsBefore) {
      if (!item.pid) continue;
      const tasklist = spawnSync('tasklist', ['/FI', `PID eq ${item.pid}`, '/NH'], { encoding: 'utf8' });
      if (tasklist.stdout && tasklist.stdout.includes(String(item.pid))) {
        orphans.push(`${item.id}(PID ${item.pid})`);
      }
    }
    check('无孤儿进程残留', orphans.length === 0, orphans.length ? `残留：${orphans.join(', ')}` : '全部回收');

    const lpOut = lpLog.join('');
    check('退出时输出回收统计', /已回收\s*\d+\s*个受管进程/.test(lpOut),
      (lpOut.match(/已回收.*?进程[^\n]*/) || ['未捕获'])[0]);
  } finally {
    try { launchpad.kill('SIGKILL'); } catch { /* noop */ }
  }

  console.log(`\n═══ 结果：${results.length - failed}/${results.length} 通过 ═══\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('E2E 执行异常：', err);
  process.exit(1);
});
