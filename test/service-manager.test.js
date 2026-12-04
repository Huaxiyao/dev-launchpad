/**
 * test/service-manager.test.js — 子进程生命周期
 *
 * 全部使用系统临时目录中的沙盒脚本作为被测子进程，
 * 不触碰真实工作区，也不启动真实业务服务。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { LogBus } from '../src/log-bus.js';
import { ServiceManager, STATUS } from '../src/service-manager.js';
import { validateServiceDefinition } from '../src/security.js';
import { probePort } from '../src/port.js';
import { makeSandbox, freePort, waitFor } from './helpers/fixtures.js';

const sandbox = makeSandbox('launchpad-proc-');
const WORKSPACE = sandbox.root;

/* ---------------- 沙盒脚本 ---------------- */
sandbox.file('echo-server.js', `
const lines = Number(process.env.FAKE_LINES || 3);
for (let i = 1; i <= lines; i += 1) {
  console.log('stdout line ' + i);
}
console.error('stderr line 1');
setInterval(function () {}, 1000);
`);

sandbox.file('http-server.js', `
const http = require('node:http');
const port = Number(process.env.FAKE_PORT);
http.createServer(function (req, res) { res.end('ok'); })
  .listen(port, '127.0.0.1', function () { console.log('listening on ' + port); });
`);

sandbox.file('crash.js', `
console.log('about to crash');
console.error('stderr line 1');
process.exit(3);
`);

sandbox.file('child.js', `
const http = require('node:http');
const port = Number(process.env.FAKE_PORT);
http.createServer(function (req, res) { res.end('ok'); })
  .listen(port, '127.0.0.1', function () { console.log('grandchild listening on ' + port); });
`);

sandbox.file('spawner.js', `
const { spawn } = require('node:child_process');
const path = require('node:path');
const child = spawn(process.execPath, [path.join(__dirname, 'child.js')], { stdio: 'inherit' });
console.log('spawner ' + process.pid + ' -> child ' + child.pid);
setInterval(function () {}, 1000);
`);

/** 构造一个通过安全校验的定义 */
function definition(overrides = {}) {
  const raw = {
    id: 'demo',
    name: '演示服务',
    command: 'node',
    args: ['echo-server.js'],
    cwd: '.',
    port: 8790,
    healthPath: '/',
    openPath: '/',
    env: {},
    description: '',
    ...overrides,
  };
  const result = validateServiceDefinition(raw, { workspaceRoot: WORKSPACE });
  assert.equal(result.ok, true, `定义校验失败：${result.errors?.join('；')}`);
  // 一致性守卫：定义中的 port 必须与沙盒脚本实际监听的端口一致。
  // 否则"端口已占用 / 端口已释放"这类断言会平凡成立（假阳性）。
  if (raw.env && raw.env.FAKE_PORT) {
    assert.equal(
      result.value.port,
      Number(raw.env.FAKE_PORT),
      '定义中的 port 必须与子进程实际监听端口一致',
    );
  }
  return result.value;
}

function makeManager() {
  const logBus = new LogBus({ capacity: 500 });
  const manager = new ServiceManager({ logBus, workspaceRoot: WORKSPACE });
  return { manager, logBus };
}

test.after(async () => {
  sandbox.cleanup();
});

/* ---------------- 启动 ---------------- */

test('启动：spawn 后进入 running 状态并拿到 pid', async () => {
  const { manager } = makeManager();
  manager.register(definition());
  const result = await manager.start('demo');
  assert.equal(result.ok, true, `启动失败：${result.error}`);
  await waitFor(() => manager.getState('demo').status === STATUS.RUNNING, { label: '进入 running' });
  const state = manager.getState('demo');
  assert.ok(state.pid > 0);
  assert.ok(state.startedAt > 0);
  await manager.stopAll();
});

test('启动：stdout / stderr 被逐行推入日志总线', async () => {
  const { manager, logBus } = makeManager();
  manager.register(definition({ env: { FAKE_LINES: '4' } }));
  await manager.start('demo');
  await waitFor(() => logBus.history().some((e) => e.text === 'stdout line 4'), {
    label: '收到 4 行 stdout',
  });
  // stdout 与 stderr 是两条独立管道，到达顺序不确定，需分别等待
  await waitFor(() => logBus.history().some((e) => e.text === 'stderr line 1'), {
    label: '收到 stderr 行',
  });
  const all = logBus.history();
  assert.ok(all.some((e) => e.text === 'stdout line 1'));
  assert.ok(all.some((e) => e.text === 'stdout line 2'));
  const err = all.find((e) => e.text === 'stderr line 1');
  assert.ok(err, '应捕获 stderr 行');
  assert.equal(err.stream, 'stderr');
  assert.equal(err.level, 'error');
  await manager.stopAll();
});

test('启动：重复启动返回 already_running', async () => {
  const { manager } = makeManager();
  manager.register(definition());
  await manager.start('demo');
  await waitFor(() => manager.getState('demo').status === STATUS.RUNNING, { label: 'running' });
  const second = await manager.start('demo');
  assert.equal(second.ok, false);
  assert.equal(second.code, 'already_running');
  await manager.stopAll();
});

test('启动：未知服务返回 service_not_found', async () => {
  const { manager } = makeManager();
  const result = await manager.start('ghost');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'service_not_found');
});

test('启动：端口被占用时拒绝启动（port_in_use）', async () => {
  const { manager } = makeManager();
  const port = await freePort();
  manager.register(definition({ args: ['http-server.js'], port, env: { FAKE_PORT: String(port) } }));
  const first = await manager.start('demo');
  assert.equal(first.ok, true);
  await waitFor(async () => (await probePort(port)).status === 'occupied', { label: '端口被占用' });

  manager.register(definition({ id: 'second', args: ['http-server.js'], port, env: { FAKE_PORT: String(port) } }));
  const second = await manager.start('second');
  assert.equal(second.ok, false);
  assert.equal(second.code, 'port_in_use');
  await manager.stopAll();
});

test('启动：force=true 时允许在占用端口上强行启动（另一个服务实例）', async () => {
  const { manager } = makeManager();
  const port = await freePort();
  manager.register(definition({ id: 'first', args: ['http-server.js'], port, env: { FAKE_PORT: String(port) } }));
  await manager.start('first');
  await waitFor(async () => (await probePort(port)).status === 'occupied', { label: '端口被占用' });

  // 另一个服务实例复用同一端口：普通启动被拒，force 放行
  manager.register(definition({ id: 'second', args: ['http-server.js'], port, env: { FAKE_PORT: String(port) } }));
  const blocked = await manager.start('second');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'port_in_use');

  const forced = await manager.start('second', { force: true });
  assert.equal(forced.ok, true, `force 启动应成功：${forced.error}`);
  await manager.stopAll();
});

test('启动：工作目录缺失时拒绝启动', async () => {
  const { manager } = makeManager();
  manager.register(definition({ cwd: 'not-exist-dir' }));
  const result = await manager.start('demo');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'cwd_missing');
});

test('启动：入口文件不存在时提前拒绝（entry_missing）', async () => {
  const { manager } = makeManager();
  // 典型错误：cwd 指向子目录，args 却用了相对工作区根的路径
  manager.register(definition({ args: ['not-there/server.mjs'] }));
  const result = await manager.start('demo');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'entry_missing');
  assert.match(result.error, /入口文件不存在/);
});

test('启动：入口文件预检忽略选项参数与包名', async () => {
  const { manager } = makeManager();
  // '-e' 开头是选项；'node:test' 不带脚本扩展名 —— 都不应被拦
  manager.register(definition({ args: ['-e', 'setInterval(function(){},60000)'] }));
  const result = await manager.start('demo');
  assert.equal(result.ok, true, `不应被入口预检拦截：${result.error}`);
  await manager.stopAll();
});

/* ---------------- 停止 ---------------- */

test('停止：进程退出且状态回到 stopped，端口释放', async () => {
  const { manager } = makeManager();
  const port = await freePort();
  manager.register(definition({ args: ['http-server.js'], port, env: { FAKE_PORT: String(port) } }));
  await manager.start('demo');
  await waitFor(async () => (await probePort(port)).status === 'occupied', { label: '端口监听中' });

  const stopped = await manager.stop('demo');
  assert.equal(stopped.ok, true);
  const state = manager.getState('demo');
  assert.equal(state.status, STATUS.STOPPED);
  assert.equal(state.pid, null);

  await waitFor(async () => (await probePort(port)).status === 'free', {
    timeoutMs: 8000,
    label: '端口释放',
  });
});

test('停止：未运行的服务返回 alreadyStopped 而非报错', async () => {
  const { manager } = makeManager();
  manager.register(definition());
  const result = await manager.stop('demo');
  assert.equal(result.ok, true);
  assert.equal(result.alreadyStopped, true);
});

test('停止：未知服务返回 service_not_found', async () => {
  const { manager } = makeManager();
  const result = await manager.stop('ghost');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'service_not_found');
});

test('停止：回收孙进程，不留孤儿（Windows taskkill /T）', async () => {
  const { manager } = makeManager();
  const port = await freePort();
  manager.register(definition({ args: ['spawner.js'], port, env: { FAKE_PORT: String(port) } }));
  await manager.start('demo');
  await waitFor(async () => (await probePort(port)).status === 'occupied', {
    timeoutMs: 8000,
    label: '孙进程开始监听',
  });

  await manager.stop('demo');

  // 关键断言：孙进程占用的端口必须被释放，否则即为孤儿进程残留
  await waitFor(async () => (await probePort(port)).status === 'free', {
    timeoutMs: 10000,
    label: '孙进程端口释放（无孤儿残留）',
  });
});

/* ---------------- 崩溃与重启 ---------------- */

test('崩溃：子进程非零退出后状态为 crashed', async () => {
  const { manager, logBus } = makeManager();
  manager.register(definition({ args: ['crash.js'] }));
  await manager.start('demo');
  await waitFor(() => manager.getState('demo').status === STATUS.CRASHED, { label: '进入 crashed' });
  const state = manager.getState('demo');
  assert.equal(state.exitCode, 3);
  assert.ok(logBus.history().some((e) => e.text === 'about to crash'));
});

test('崩溃：lastError 透出子进程 stderr 的真实原因', async () => {
  const { manager } = makeManager();
  manager.register(definition({ args: ['crash.js'] }));
  await manager.start('demo');
  await waitFor(() => manager.getState('demo').status === STATUS.CRASHED, { label: '进入 crashed' });
  const { lastError } = manager.getState('demo');
  assert.ok(lastError, '应记录失败原因');
  assert.match(lastError, /进程退出/);
  assert.match(lastError, /stderr line 1/, '应包含 stderr 尾部内容');
});

test('重启：停止后重新拉起，pid 变化', async () => {
  const { manager } = makeManager();
  manager.register(definition());
  await manager.start('demo');
  await waitFor(() => manager.getState('demo').status === STATUS.RUNNING, { label: 'running' });
  const firstPid = manager.getState('demo').pid;

  const result = await manager.restart('demo');
  assert.equal(result.ok, true);
  await waitFor(() => manager.getState('demo').status === STATUS.RUNNING, { label: '重启后 running' });
  const secondPid = manager.getState('demo').pid;
  assert.notEqual(firstPid, secondPid);
  await manager.stopAll();
});

/* ---------------- 巡检 ---------------- */

test('巡检：端口与健康状态正确反映真实情况', async () => {
  const { manager } = makeManager();
  const port = await freePort();
  manager.register(definition({ args: ['http-server.js'], port, env: { FAKE_PORT: String(port) } }));
  await manager.start('demo');
  await waitFor(async () => (await probePort(port)).status === 'occupied', { label: '监听中' });

  const result = await manager.inspect('demo');
  assert.equal(result.ok, true);
  assert.equal(result.portState, 'occupied');
  assert.equal(result.health.ok, true);
  assert.equal(result.health.status, 200);
  await manager.stopAll();
});

test('巡检：服务停止后健康检查转为失败', async () => {
  const { manager } = makeManager();
  const port = await freePort();
  manager.register(definition({ args: ['http-server.js'], port, env: { FAKE_PORT: String(port) } }));
  await manager.start('demo');
  await waitFor(async () => (await probePort(port)).status === 'occupied', { label: '监听中' });
  await manager.stop('demo');
  await waitFor(async () => (await probePort(port)).status === 'free', { label: '端口释放' });

  const result = await manager.inspect('demo');
  assert.equal(result.health.ok, false);
});

test('巡检：inspectAll 覆盖全部服务', async () => {
  const { manager } = makeManager();
  manager.register(definition({ id: 'a' }));
  manager.register(definition({ id: 'b' }));
  const results = await manager.inspectAll();
  assert.equal(results.length, 2);
});

/* ---------------- 全量回收 ---------------- */

test('stopAll：一次性回收所有受管进程', async () => {
  const { manager } = makeManager();
  const portA = await freePort();
  const portB = await freePort();
  manager.register(definition({ id: 'a', args: ['http-server.js'], port: portA, env: { FAKE_PORT: String(portA) } }));
  manager.register(definition({ id: 'b', args: ['http-server.js'], port: portB, env: { FAKE_PORT: String(portB) } }));
  await manager.start('a');
  await manager.start('b');
  await waitFor(async () => (await probePort(portA)).status === 'occupied'
    && (await probePort(portB)).status === 'occupied', { label: '两个服务都在监听' });

  await manager.stopAll();
  await waitFor(async () => (await probePort(portA)).status === 'free'
    && (await probePort(portB)).status === 'free', { timeoutMs: 10000, label: '全部端口释放' });
  assert.equal(manager.getState('a').status, STATUS.STOPPED);
  assert.equal(manager.getState('b').status, STATUS.STOPPED);
});

test('killAllSync：同步兜底回收（进程退出钩子路径）', async () => {
  const { manager } = makeManager();
  const port = await freePort();
  manager.register(definition({ args: ['http-server.js'], port, env: { FAKE_PORT: String(port) } }));
  await manager.start('demo');
  await waitFor(async () => (await probePort(port)).status === 'occupied', { label: '监听中' });

  const killed = manager.killAllSync();
  assert.ok(killed >= 1);
  await waitFor(async () => (await probePort(port)).status === 'free', {
    timeoutMs: 10000,
    label: '同步回收后端口释放',
  });
  assert.equal(manager.getState('demo').status, STATUS.STOPPED);
});

test('移除：删除服务前先停止其进程', async () => {
  const { manager } = makeManager();
  const port = await freePort();
  manager.register(definition({ args: ['http-server.js'], port, env: { FAKE_PORT: String(port) } }));
  await manager.start('demo');
  await waitFor(async () => (await probePort(port)).status === 'occupied', { label: '监听中' });

  const removed = await manager.remove('demo');
  assert.equal(removed, true);
  assert.equal(manager.get('demo'), null);
  await waitFor(async () => (await probePort(port)).status === 'free', { timeoutMs: 8000, label: '端口释放' });
});

test('状态汇总：getAllStates 返回全部字段', async () => {
  const { manager } = makeManager();
  manager.register(definition());
  const states = manager.getAllStates();
  assert.equal(states.length, 1);
  for (const key of ['id', 'name', 'command', 'args', 'cwd', 'port', 'status', 'portState']) {
    assert.ok(key in states[0], `状态缺少字段 ${key}`);
  }
});
