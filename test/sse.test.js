/**
 * test/sse.test.js — SSE 实时日志通道
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createServer } from '../src/server.js';
import { makeSandbox, collectSse, waitFor } from './helpers/fixtures.js';

const sandbox = makeSandbox('launchpad-sse-');

test.after(() => sandbox.cleanup());

/** 启动一个绑定到随机端口的总控台实例 */
async function boot() {
  const ctx = await createServer({
    workspaceRoot: sandbox.root,
    services: [],
    servicesFile: `${sandbox.root}/services.json`,
  });
  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const { port } = ctx.server.address();
  return { ...ctx, port, base: `http://127.0.0.1:${port}` };
}

function openSse(base, path = '/api/events') {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}${path}`, (res) => resolve({ req, res }));
    req.on('error', reject);
  });
}

test('SSE：握手返回正确的响应头', async () => {
  const app = await boot();
  try {
    const { res } = await openSse(app.base);
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /text\/event-stream/);
    assert.match(res.headers['cache-control'], /no-cache/);
    assert.equal(res.headers['x-accel-buffering'], 'no');
    res.destroy();
  } finally {
    app.sseHub.closeAll();
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
  }
});

test('SSE：连接后立即补发历史日志', async () => {
  const app = await boot();
  try {
    app.logBus.push({ serviceId: 'demo', stream: 'stdout', text: 'history-1' });
    app.logBus.push({ serviceId: 'demo', stream: 'stdout', text: 'history-2' });

    const { res } = await openSse(app.base);
    const collector = collectSse(res);
    await collector.waitForLog(2);
    assert.equal(collector.logs[0].text, 'history-1');
    assert.equal(collector.logs[1].text, 'history-2');
    res.destroy();
  } finally {
    app.sseHub.closeAll();
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
  }
});

test('SSE：新日志实时推送到已连接的客户端', async () => {
  const app = await boot();
  try {
    const { res } = await openSse(app.base);
    const collector = collectSse(res);
    await waitFor(() => app.sseHub.clientCount === 1, { label: '客户端接入' });

    app.logBus.push({ serviceId: 'demo', stream: 'stdout', text: 'live-push' });
    await collector.waitForLog(1);
    assert.equal(collector.logs[0].text, 'live-push');
    assert.equal(collector.logs[0].serviceId, 'demo');
    res.destroy();
  } finally {
    app.sseHub.closeAll();
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
  }
});

test('SSE：按 serviceId 过滤只推送对应服务的日志', async () => {
  const app = await boot();
  try {
    const { res } = await openSse(app.base, '/api/events?serviceId=alpha');
    const collector = collectSse(res);
    await waitFor(() => app.sseHub.clientCount === 1, { label: '客户端接入' });

    app.logBus.push({ serviceId: 'beta', stream: 'stdout', text: 'other-service' });
    app.logBus.push({ serviceId: 'alpha', stream: 'stdout', text: 'my-service' });

    await collector.waitForLog(1);
    await new Promise((r) => setTimeout(r, 150));
    const texts = collector.logs.map((e) => e.text);
    assert.ok(texts.includes('my-service'));
    assert.ok(!texts.includes('other-service'), '不应推送其他服务的日志');
    res.destroy();
  } finally {
    app.sseHub.closeAll();
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
  }
});

test('SSE：客户端断开后连接被回收', async () => {
  const app = await boot();
  try {
    const { req, res } = await openSse(app.base);
    await waitFor(() => app.sseHub.clientCount === 1, { label: '客户端接入' });
    res.destroy();
    req.destroy();
    await waitFor(() => app.sseHub.clientCount === 0, { label: '连接回收' });
  } finally {
    app.sseHub.closeAll();
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
  }
});

test('SSE：事件帧格式为 event/data 空行分隔', async () => {
  const app = await boot();
  try {
    const { res } = await openSse(app.base);
    const collector = collectSse(res);
    await waitFor(() => app.sseHub.clientCount === 1, { label: '客户端接入' });
    app.logBus.push({ serviceId: 'demo', stream: 'stdout', text: 'frame-check' });
    await collector.waitForLog(1);
    res.destroy();
  } finally {
    app.sseHub.closeAll();
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
  }
});
