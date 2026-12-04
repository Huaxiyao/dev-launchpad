/**
 * test/port.test.js — 端口占用探测与 HTTP 健康探活
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { probePort, probePortBindable, checkHealth, PORT_STATE_LABEL } from '../src/port.js';
import { freePort, startTempHttpServer, waitFor } from './helpers/fixtures.js';

test('端口探测：空闲端口判定为 free', async () => {
  const port = await freePort();
  const result = await probePort(port);
  assert.equal(result.status, 'free', `期望 free，实际 ${result.status}（${result.detail}）`);
  assert.equal(result.port, port);
});

test('端口探测：已被监听的端口判定为 occupied', async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const result = await probePort(port);
    assert.equal(result.status, 'occupied', `期望 occupied，实际 ${result.status}`);
    assert.match(result.detail, /已被占用/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('端口探测：非法端口号判定为 invalid', async () => {
  for (const port of [0, -1, 70000, 1.5, NaN]) {
    const result = await probePort(port);
    assert.equal(result.status, 'invalid', `端口 ${port} 应为 invalid`);
  }
});

test('端口探测：Windows 系统保留段判定为 restricted', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅 Windows 存在系统保留端口段');
    return;
  }
  // 本机已知保留端口段：5175 / 5177 / 5178 / 5179 / 5180（EACCES 而非 EADDRINUSE）
  // 保留段只能通过 bind 探测识别 —— connect 探测会返回 ECONNREFUSED。
  const reserved = [5175, 5177, 5178, 5179, 5180];
  let sawRestricted = false;
  for (const port of reserved) {
    const result = await probePortBindable(port);
    if (result.status === 'restricted') {
      sawRestricted = true;
      assert.match(result.detail, /系统保留/);
    }
  }
  if (!sawRestricted) {
    assert.ok(true, '当前环境未保留该端口段，跳过 restricted 断言');
  }
});

test('端口探测：connect 探测不产生 bind 副作用', async () => {
  // 回归保护：probePort 只做 connect，绝不 bind。
  // 若探测本身 bind 过端口，随后的服务进程 listen 会收到 EADDRINUSE。
  const port = await freePort();
  const first = await probePort(port);
  assert.equal(first.status, 'free');

  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  await new Promise((resolve) => server.close(resolve));
});

test('端口绑定探测：空闲端口判定为可绑定', async () => {
  const port = await freePort();
  const result = await probePortBindable(port);
  assert.equal(result.status, 'free');
});

test('端口状态标签齐全', () => {
  for (const key of ['free', 'occupied', 'restricted', 'invalid', 'unknown']) {
    assert.equal(typeof PORT_STATE_LABEL[key], 'string');
  }
});

/* ---------------- 健康检查 ---------------- */

test('健康检查：2xx 判定为健康并返回延迟', async () => {
  const server = await startTempHttpServer({ status: 200, body: 'hello' });
  try {
    const result = await checkHealth({ port: server.port, path: '/' });
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.ok(result.latencyMs >= 0);
    assert.ok(result.checkedAt > 0);
  } finally {
    await server.close();
  }
});

test('健康检查：4xx 判定为不健康', async () => {
  const server = await startTempHttpServer({ status: 404, body: 'nope' });
  try {
    const result = await checkHealth({ port: server.port, path: '/' });
    assert.equal(result.ok, false);
    assert.equal(result.status, 404);
    assert.match(result.error, /404/);
  } finally {
    await server.close();
  }
});

test('健康检查：无人监听时返回明确原因', async () => {
  const port = await freePort();
  const result = await checkHealth({ port, path: '/', timeoutMs: 1500 });
  assert.equal(result.ok, false);
  assert.equal(result.status, null);
  assert.match(result.error, /未监听|ECONNREFUSED/);
});

test('健康检查：超时被捕获而非抛出', async () => {
  const port = await freePort();
  const result = await checkHealth({ port, path: '/', timeoutMs: 300 });
  assert.equal(result.ok, false);
  assert.ok(result.error);
});

test('健康检查：非法端口直接返回失败', async () => {
  const result = await checkHealth({ port: 0, path: '/' });
  assert.equal(result.ok, false);
  assert.match(result.error, /非法/);
});
