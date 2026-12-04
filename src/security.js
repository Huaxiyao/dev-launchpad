/**
 * security.js — 输入校验与沙箱边界
 *
 * 本模块是唯一的"信任边界"入口：任何来自页面/API 的服务定义，
 * 都必须先经过 validateServiceDefinition() 才能进入运行时。
 *
 * 防线（详见 DESIGN.md §5.2）：
 *   1. 命令参数数组化（shell:false），参数不经 shell 解析
 *   2. 命令白名单（仅允许解释器级别的裸命令）
 *   3. shell 元字符拦截
 *   4. 工作目录必须落在 workspaceRoot 白名单内
 */

import path from 'node:path';
import fs from 'node:fs';

/**
 * 允许被纳管的命令白名单。
 *
 * 只收录"真正的可执行文件"（.exe）：Windows 上 npm/npx 这类 .cmd 脚本
 * 无法以 shell:false 启动（实测 spawn npm.cmd → EINVAL），而用 shell 启动
 * 又会引入注入面，故不纳入白名单。需要跑 npm script 时请改用 `node <脚本>`。
 */
export const ALLOWED_COMMANDS = Object.freeze([
  'node',
  'nodejs',
  'python',
  'python3',
  'py',
  'bun',
  'deno',
]);

/** 环境变量名白名单：只允许大写下划线风格。 */
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

/** 服务 id：短小、稳定、URL 安全。 */
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** shell 元字符 —— 数组化传参下本就无害，但仍然拦截以防实现变更。 */
const SHELL_META_RE = /[;&|`$><\n\r]|\$\(|\|\|/;

/** 允许出现在参数中的常见无害标点（保守放行，避免误杀正常参数）。 */
const SAFE_ARG_RE = /^[^<>"'`;&|$\n\r]*$/;

/**
 * healthPath / openPath：站点内路径。
 * 禁止 query 与 fragment —— 健康检查路径需要能原样拼到 URL 上而不产生歧义。
 */
const HTTP_PATH_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/;

const MAX_NAME_LEN = 40;
const MAX_ARG_LEN = 200;
const MAX_ARGS = 32;
const MAX_DESC_LEN = 120;
const MAX_ENV_KEYS = 16;

const ERROR_MESSAGES = {
  id: 'id 必须匹配 ^[a-z0-9][a-z0-9_-]{1,31}$',
  name: `name 必须是 1..${MAX_NAME_LEN} 字符的字符串`,
  command: `command 必须来自白名单：${ALLOWED_COMMANDS.join(' / ')}`,
  args: `args 必须是长度 <= ${MAX_ARGS} 的字符串数组，且不含 shell 元字符`,
  cwd: 'cwd 必须是工作区内的相对目录路径',
  port: 'port 必须是 1..65535 的整数',
  healthPath: 'healthPath 必须是以 / 开头的合法 URL 路径',
  openPath: 'openPath 必须是以 / 开头的合法 URL 路径',
  env: `env 键名必须匹配 ^[A-Z_][A-Z0-9_]*$ 且不超过 ${MAX_ENV_KEYS} 个`,
  description: `description 必须是 <= ${MAX_DESC_LEN} 字符的字符串`,
};

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 解析命令：接受白名单内的裸命令名，或 basename 在白名单内的绝对路径。
 * @returns {{ok: true, value: string} | {ok: false, error: string}}
 */
export function validateCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') {
    return { ok: false, error: ERROR_MESSAGES.command };
  }
  const raw = command.trim();

  if (raw.includes('/') || raw.includes('\\')) {
    // 绝对/相对路径形式：仅当 basename 命中白名单才放行
    const base = path.basename(raw).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
    if (!ALLOWED_COMMANDS.includes(base)) {
      return { ok: false, error: ERROR_MESSAGES.command };
    }
    return { ok: true, value: raw };
  }

  const lower = raw.toLowerCase();
  if (!ALLOWED_COMMANDS.includes(lower)) {
    return { ok: false, error: ERROR_MESSAGES.command };
  }
  // Windows 下 npm/npx 实际是 .cmd 脚本，交给 shell:false 的 spawn 时需显式处理
  return { ok: true, value: lower };
}

/**
 * 校验 args 数组。
 */
export function validateArgs(args) {
  if (!Array.isArray(args)) {
    return { ok: false, error: ERROR_MESSAGES.args };
  }
  if (args.length > MAX_ARGS) {
    return { ok: false, error: ERROR_MESSAGES.args };
  }
  for (const arg of args) {
    if (typeof arg !== 'string') {
      return { ok: false, error: ERROR_MESSAGES.args };
    }
    if (arg.length > MAX_ARG_LEN) {
      return { ok: false, error: ERROR_MESSAGES.args };
    }
    if (!SAFE_ARG_RE.test(arg) || SHELL_META_RE.test(arg)) {
      return { ok: false, error: `参数包含被禁止的 shell 元字符：${arg.slice(0, 60)}` };
    }
  }
  return { ok: true, value: [...args] };
}

/**
 * 校验工作目录：必须是相对路径，解析后落在 workspaceRoot 内。
 * @param {string} cwd
 * @param {string} workspaceRoot 绝对路径
 */
export function validateCwd(cwd, workspaceRoot) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return { ok: false, error: ERROR_MESSAGES.cwd };
  }
  const raw = cwd.trim();
  if (path.isAbsolute(raw)) {
    return { ok: false, error: ERROR_MESSAGES.cwd };
  }
  // 拒绝任何形式的父级跳转
  if (raw.split(/[\\/]/).some((seg) => seg === '..')) {
    return { ok: false, error: ERROR_MESSAGES.cwd };
  }
  const root = path.resolve(workspaceRoot);
  const resolved = path.resolve(root, raw);
  const rel = path.relative(root, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: ERROR_MESSAGES.cwd };
  }
  return { ok: true, value: resolved };
}

/**
 * 校验 HTTP 路径。
 */
export function validateHttpPath(value, field) {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: '/' };
  }
  if (typeof value !== 'string' || !HTTP_PATH_RE.test(value)) {
    return { ok: false, error: ERROR_MESSAGES[field] };
  }
  // 协议相对路径（//host）会产生歧义，一律拒绝
  if (value.startsWith('//')) {
    return { ok: false, error: ERROR_MESSAGES[field] };
  }
  return { ok: true, value };
}

/**
 * 校验 env。
 */
export function validateEnv(env) {
  if (env === undefined || env === null) return { ok: true, value: {} };
  if (!isPlainObject(env)) return { ok: false, error: ERROR_MESSAGES.env };
  const keys = Object.keys(env);
  if (keys.length > MAX_ENV_KEYS) return { ok: false, error: ERROR_MESSAGES.env };
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_KEY_RE.test(key)) return { ok: false, error: `${ERROR_MESSAGES.env}（违规键：${key}）` };
    if (typeof value !== 'string' || value.length > 200) {
      return { ok: false, error: `env.${key} 必须是 <= 200 字符的字符串` };
    }
    if (SHELL_META_RE.test(value)) {
      return { ok: false, error: `env.${key} 含被禁止的 shell 元字符` };
    }
    out[key] = value;
  }
  return { ok: true, value: out };
}

/**
 * 完整校验一个服务定义。
 *
 * @param {unknown} input 来自页面的原始对象
 * @param {{workspaceRoot: string}} ctx
 * @returns {{ok: true, value: object} | {ok: false, errors: string[]}}
 */
export function validateServiceDefinition(input, ctx) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['服务定义必须是 JSON 对象'] };
  }

  // --- id ---
  let id = '';
  if (typeof input.id !== 'string' || !ID_RE.test(input.id)) {
    errors.push(ERROR_MESSAGES.id);
  } else {
    id = input.id;
  }

  // --- name ---
  let name = '';
  if (typeof input.name !== 'string' || input.name.trim() === '' || input.name.length > MAX_NAME_LEN) {
    errors.push(ERROR_MESSAGES.name);
  } else {
    name = input.name.trim();
  }

  // --- command ---
  const cmd = validateCommand(input.command);
  if (!cmd.ok) errors.push(cmd.error);

  // --- args ---
  const args = validateArgs(input.args === undefined ? [] : input.args);
  if (!args.ok) errors.push(args.error);

  // --- cwd ---
  const cwd = validateCwd(input.cwd === undefined ? '.' : input.cwd, ctx.workspaceRoot);
  if (!cwd.ok) errors.push(cwd.error);

  // --- port ---
  let port = 0;
  const portNum = typeof input.port === 'string' ? Number(input.port) : input.port;
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    errors.push(ERROR_MESSAGES.port);
  } else {
    port = portNum;
  }

  // --- healthPath / openPath ---
  const healthPath = validateHttpPath(input.healthPath, 'healthPath');
  if (!healthPath.ok) errors.push(healthPath.error);
  const openPath = validateHttpPath(input.openPath, 'openPath');
  if (!openPath.ok) errors.push(openPath.error);

  // --- env ---
  const env = validateEnv(input.env);
  if (!env.ok) errors.push(env.error);

  // --- description ---
  let description = '';
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== 'string' || input.description.length > MAX_DESC_LEN) {
      errors.push(ERROR_MESSAGES.description);
    } else {
      description = input.description.trim();
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      id,
      name,
      command: cmd.value,
      args: args.value,
      cwd: cwd.value,
      cwdRelative: path.relative(path.resolve(ctx.workspaceRoot), cwd.value) || '.',
      port,
      healthPath: healthPath.value,
      openPath: openPath.value,
      env: env.value,
      description,
    },
  };
}

/**
 * 额外一层"防御性目录"检查：确保 cwd 真实存在且确实是目录。
 * 用于运行时（而非仅表单校验）。
 */
export function ensureDirectoryExists(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 构造只绑定回环地址的 URL。
 */
export function localUrl(port, urlPath = '/') {
  const clean = typeof urlPath === 'string' && urlPath.startsWith('/') ? urlPath : '/';
  return `http://127.0.0.1:${port}${clean}`;
}
