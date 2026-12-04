/**
 * test/log-bus.test.js — 日志环形缓冲与广播
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { LogBus } from '../src/log-bus.js';

test('日志总线：push 后进入缓冲并带序号与时间戳', () => {
  const bus = new LogBus();
  const event = bus.push({ serviceId: 'demo', stream: 'stdout', text: 'hello' });
  assert.equal(event.seq, 1);
  assert.equal(event.serviceId, 'demo');
  assert.equal(event.stream, 'stdout');
  assert.equal(event.level, 'info');
  assert.ok(event.ts > 0);
  assert.equal(bus.size, 1);
});

test('日志总线：stderr 自动标记为 error 级别', () => {
  const bus = new LogBus();
  const event = bus.push({ serviceId: 'demo', stream: 'stderr', text: 'boom' });
  assert.equal(event.level, 'error');
});

test('日志总线：环形缓冲超出容量时丢弃最旧的记录', () => {
  const bus = new LogBus({ capacity: 5 });
  for (let i = 0; i < 12; i += 1) {
    bus.push({ serviceId: 'demo', text: `line-${i}` });
  }
  assert.equal(bus.size, 5);
  const texts = bus.history().map((e) => e.text);
  assert.deepEqual(texts, ['line-7', 'line-8', 'line-9', 'line-10', 'line-11']);
});

test('日志总线：按服务过滤历史', () => {
  const bus = new LogBus();
  bus.push({ serviceId: 'a', text: 'a1' });
  bus.push({ serviceId: 'b', text: 'b1' });
  bus.push({ serviceId: 'a', text: 'a2' });
  const onlyA = bus.history({ serviceId: 'a' });
  assert.equal(onlyA.length, 2);
  assert.ok(onlyA.every((e) => e.serviceId === 'a'));
  const all = bus.history({ serviceId: 'all' });
  assert.equal(all.length, 3);
});

test('日志总线：history 支持 limit 截断（取最新）', () => {
  const bus = new LogBus();
  for (let i = 0; i < 10; i += 1) bus.push({ serviceId: 'a', text: `t${i}` });
  const limited = bus.history({ limit: 3 });
  assert.equal(limited.length, 3);
  assert.deepEqual(limited.map((e) => e.text), ['t7', 't8', 't9']);
});

test('日志总线：订阅者收到实时推送，退订后不再收到', () => {
  const bus = new LogBus();
  const received = [];
  const unsubscribe = bus.subscribe((e) => received.push(e.text));
  bus.push({ serviceId: 'a', text: 'one' });
  assert.deepEqual(received, ['one']);
  unsubscribe();
  bus.push({ serviceId: 'a', text: 'two' });
  assert.deepEqual(received, ['one']);
});

test('日志总线：多个订阅者互不影响', () => {
  const bus = new LogBus();
  const a = [];
  const b = [];
  bus.subscribe((e) => a.push(e.text));
  const offB = bus.subscribe((e) => b.push(e.text));
  bus.push({ text: 'x' });
  offB();
  bus.push({ text: 'y' });
  assert.deepEqual(a, ['x', 'y']);
  assert.deepEqual(b, ['x']);
});

test('日志总线：clear 可清空全部或指定服务', () => {
  const bus = new LogBus();
  bus.push({ serviceId: 'a', text: '1' });
  bus.push({ serviceId: 'b', text: '2' });
  assert.equal(bus.clear('a'), 1);
  assert.equal(bus.size, 1);
  bus.clear();
  assert.equal(bus.size, 0);
});
