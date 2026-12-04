/**
 * config.js — 工作区解析、默认服务定义与持久化
 */

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** dev-launchpad 自身目录 */
export const APP_DIR = path.resolve(here, '..');

/**
 * 工作区根目录 —— dev-launchpad 的父目录（反重力项目文件夹）。
 * 可用 DEV_LAUNCHPAD_WORKSPACE 覆盖（测试用）。
 */
export function resolveWorkspaceRoot() {
  const fromEnv = process.env.DEV_LAUNCHPAD_WORKSPACE;
  if (fromEnv) return path.resolve(fromEnv);
  return path.resolve(APP_DIR, '..');
}

/**
 * 服务定义持久化文件路径。
 * 可用 DEV_LAUNCHPAD_SERVICES_FILE 覆盖（测试隔离用，避免污染真实目录）。
 */
export function getServicesFile() {
  const override = process.env.DEV_LAUNCHPAD_SERVICES_FILE;
  if (override) return path.resolve(override);
  return path.join(APP_DIR, 'services.json');
}

/** 总控台自身默认端口（避开本机 Windows 保留段 5175-5180） */
export const DEFAULT_PORT = 8790;

/** 备用端口 */
export const FALLBACK_PORTS = [8791, 8792, 8793];

/**
 * 默认纳管的两个工作区服务。
 * cwd 一律使用相对工作区根的路径，便于迁移。
 */
export const DEFAULT_SERVICES = [
  {
    id: 'showcase',
    name: '作品展厅',
    command: 'node',
    // 入口路径相对于 cwd 解析，与 cwd 保持一致
    args: ['server.mjs'],
    cwd: 'showcase/tools',
    port: 8123,
    healthPath: '/index.html',
    openPath: '/',
    env: {},
    description: '展厅静态站点（file:// 下 ES module 会被 CORS 拦截，必须走 HTTP）',
  },
  {
    id: 'video-downloader',
    name: '视频下载器',
    command: 'python',
    args: ['server.py', '--port', '8765', '--no-browser'],
    cwd: 'video-downloader',
    port: 8765,
    healthPath: '/',
    openPath: '/',
    env: { PYTHONUTF8: '1' },
    description: 'B站 / 抖音视频下载本地服务（Python 标准库实现）',
  },
];

/**
 * 读取持久化的服务定义。
 * 若文件不存在或损坏，回退到默认定义。
 * @param {string} [filePath]
 * @returns {Array<object>}
 */
export function loadServices(filePath) {
  const target = filePath || getServicesFile();
  try {
    if (!fs.existsSync(target)) {
      return DEFAULT_SERVICES.map((s) => ({ ...s }));
    }
    const raw = fs.readFileSync(target, 'utf8');
    const parsed = JSON.parse(raw);
    // 文件存在且是合法数组 → 尊重用户配置（空数组表示用户显式清空）
    if (!Array.isArray(parsed)) {
      return DEFAULT_SERVICES.map((s) => ({ ...s }));
    }
    return parsed;
  } catch {
    return DEFAULT_SERVICES.map((s) => ({ ...s }));
  }
}

/**
 * 持久化服务定义（原子写：先写临时文件再 rename）。
 * @param {Array<object>} services
 * @param {string} [filePath]
 * @returns {boolean} 是否写入成功
 */
export function saveServices(services, filePath) {
  const target = filePath || getServicesFile();
  try {
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(services, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, target);
    return true;
  } catch {
    return false;
  }
}
