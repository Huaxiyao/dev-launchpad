/**
 * test/security.test.js — 输入校验与沙箱边界
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  validateServiceDefinition,
  validateCommand,
  validateArgs,
  validateCwd,
  validateEnv,
  validateHttpPath,
  localUrl,
  ALLOWED_COMMANDS,
} from '../src/security.js';
import { makeSandbox } from './helpers/fixtures.js';

const sandbox = makeSandbox('launchpad-sec-');
const WORKSPACE = sandbox.root;

test.after(() => sandbox.cleanup());

function base(overrides = {}) {
  return {
    id: 'demo',
    name: '演示服务',
    command: 'node',
    args: ['server/index.js'],
    cwd: 'my-project',
    port: 9000,
    healthPath: '/health',
    openPath: '/',
    env: {},
    description: '演示',
    ...overrides,
  };
}

function check(overrides = {}) {
  return validateServiceDefinition(base(overrides), { workspaceRoot: WORKSPACE });
}

/* ---------------- 命令白名单 ---------------- */

test('命令白名单：接受 node / python 等白名单命令', () => {
  for (const cmd of ALLOWED_COMMANDS) {
    const result = validateCommand(cmd);
    assert.equal(result.ok, true, `${cmd} 应被接受`);
    assert.equal(result.value, cmd);
  }
});

test('命令白名单：拒绝任意 shell 与非白名单程序', () => {
  for (const cmd of ['bash', 'sh', 'cmd', 'powershell', 'rm', 'curl', 'wscript', 'node.exe&&calc']) {
    const result = validateCommand(cmd);
    assert.equal(result.ok, false, `${cmd} 应被拒绝`);
  }
});

test('命令白名单：拒绝空值与错误类型', () => {
  assert.equal(validateCommand('').ok, false);
  assert.equal(validateCommand('   ').ok, false);
  assert.equal(validateCommand(null).ok, false);
  assert.equal(validateCommand(123).ok, false);
  assert.equal(validateCommand({}).ok, false);
});

test('命令白名单：绝对路径形式按 basename 判定', () => {
  assert.equal(validateCommand('C:/Program Files/nodejs/node.exe').ok, true);
  assert.equal(validateCommand('/usr/bin/python3').ok, true);
  assert.equal(validateCommand('C:/Windows/System32/cmd.exe').ok, false);
  assert.equal(validateCommand('C:/evil/payload.exe').ok, false);
});

/* ---------------- 参数元字符 ---------------- */

test('参数校验：允许普通路径与选项', () => {
  const result = validateArgs(['server/index.js', '--port', '9000', '--no-browser']);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, ['server/index.js', '--port', '9000', '--no-browser']);
});

test('参数校验：拦截 shell 元字符注入载荷', () => {
  const payloads = [
    'server.js; rm -rf /',
    'server.js && calc.exe',
    'server.js | tee out.txt',
    '$(whoami)',
    '`whoami`',
    'a > b',
    'a < b',
    'a\nb',
    'a\rb',
    'a || b',
  ];
  for (const payload of payloads) {
    const result = validateArgs([payload]);
    assert.equal(result.ok, false, `载荷应被拦截：${JSON.stringify(payload)}`);
  }
});

test('参数校验：拒绝非数组、超长与过多参数', () => {
  assert.equal(validateArgs('server.js').ok, false);
  assert.equal(validateArgs([123]).ok, false);
  assert.equal(validateArgs(['x'.repeat(201)]).ok, false);
  assert.equal(validateArgs(new Array(33).fill('a')).ok, false);
});

/* ---------------- 工作目录白名单 ---------------- */

test('工作目录：接受工作区内的相对路径', () => {
  const result = validateCwd('my-project/sub', WORKSPACE);
  assert.equal(result.ok, true);
  assert.equal(result.value, path.resolve(WORKSPACE, 'my-project', 'sub'));
});

test('工作目录：拒绝父级跳转与绝对路径', () => {
  for (const cwd of ['..', '../..', 'a/../../b', 'a/b/../../..', path.resolve(WORKSPACE, 'x')]) {
    const result = validateCwd(cwd, WORKSPACE);
    assert.equal(result.ok, false, `应拒绝：${cwd}`);
  }
});

test('工作目录：拒绝 Windows 盘符与 UNC 路径', () => {
  assert.equal(validateCwd('C:/Windows', WORKSPACE).ok, false);
  assert.equal(validateCwd('\\\\server\\share', WORKSPACE).ok, false);
});

/* ---------------- 环境变量 ---------------- */

test('环境变量：接受合法键值', () => {
  const result = validateEnv({ PORT: '9000', PYTHONUTF8: '1' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { PORT: '9000', PYTHONUTF8: '1' });
});

test('环境变量：拒绝非法键名与含元字符的值', () => {
  assert.equal(validateEnv({ 'lowercase': 'x' }).ok, false);
  assert.equal(validateEnv({ 'A-B': 'x' }).ok, false);
  assert.equal(validateEnv({ PATH: 'a;rm' }).ok, false);
  assert.equal(validateEnv({ A: 123 }).ok, false);
  assert.equal(validateEnv('nope').ok, false);
});

/* ---------------- HTTP 路径 ---------------- */

test('HTTP 路径：默认与校验', () => {
  assert.equal(validateHttpPath(undefined, 'healthPath').value, '/');
  assert.equal(validateHttpPath('/index.html', 'healthPath').ok, true);
  assert.equal(validateHttpPath('/a/b?c=1', 'healthPath').ok, false);
  assert.equal(validateHttpPath('javascript:alert(1)', 'healthPath').ok, false);
  assert.equal(validateHttpPath('//evil.com', 'healthPath').ok, false);
});

/* ---------------- 完整定义 ---------------- */

test('完整定义：合法定义通过并补全 cwdRelative', () => {
  const result = check();
  assert.equal(result.ok, true);
  assert.equal(result.value.cwdRelative, 'my-project');
  assert.equal(result.value.port, 9000);
});

test('完整定义：非法字段汇总为错误列表', () => {
  const result = check({ id: 'Bad ID!', port: 70000, command: 'bash', cwd: '../escape' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.length >= 4, `应有多条错误，实际 ${result.errors.length}`);
});

test('完整定义：拒绝非对象输入', () => {
  for (const input of [null, undefined, 'x', 42, []]) {
    const result = validateServiceDefinition(input, { workspaceRoot: WORKSPACE });
    assert.equal(result.ok, false);
  }
});

test('完整定义：拒绝重复字段注入（__proto__）', () => {
  const payload = JSON.parse('{"id":"x1","name":"n","command":"node","args":[],"cwd":".","port":9000,"__proto__":{"polluted":true}}');
  const result = validateServiceDefinition(payload, { workspaceRoot: WORKSPACE });
  assert.equal(result.ok, true);
  assert.equal({}.polluted, undefined, '原型链不应被污染');
});

test('本地 URL 构造固定为 127.0.0.1', () => {
  assert.equal(localUrl(8790, '/'), 'http://127.0.0.1:8790/');
  assert.equal(localUrl(8088, '/x'), 'http://127.0.0.1:8088/x');
  assert.equal(localUrl(8790, 'bad'), 'http://127.0.0.1:8790/');
});
