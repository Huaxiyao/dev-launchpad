/**
 * service-manager.js — 子进程生命周期管理
 *
 * 职责：
 *   - 依据安全校验后的定义 spawn 子进程（shell:false，argv 数组）
 *   - 逐行采集 stdout/stderr 推送至 LogBus
 *   - 优雅停止：Windows 用 taskkill /T /F 终结进程树，POSIX 用进程组信号
 *   - 记录运行状态供前端轮询
 *
 * 停止策略详见 DESIGN.md §4.2 / §4.4。
 */

import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import path from 'node:path';
import fs from 'node:fs';

import { probePort, probePortBindable, checkHealth } from './port.js';
import { ensureDirectoryExists } from './security.js';

const IS_WINDOWS = process.platform === 'win32';

/** 进程状态机 */
export const STATUS = Object.freeze({
  STOPPED: 'stopped',
  STARTING: 'starting',
  RUNNING: 'running',
  STOPPING: 'stopping',
  CRASHED: 'crashed',
});

/**
 * 单个受管服务的运行时句柄。
 */
class ManagedProcess {
  constructor(definition) {
    this.definition = definition;
    this.status = STATUS.STOPPED;
    this.child = null;
    this.pid = null;
    this.startedAt = null;
    this.exitCode = null;
    this.lastError = null;
    this.portState = 'unknown';
    this.health = null;
    this.stopping = false;
    /** 最近若干行 stderr —— 崩溃时用于回溯真实原因 */
    this.recentStderr = [];
  }

  get running() {
    return this.status === STATUS.RUNNING || this.status === STATUS.STARTING;
  }

  pushStderr(line) {
    this.recentStderr.push(line);
    if (this.recentStderr.length > 12) this.recentStderr.shift();
  }
}

/** 脚本文件扩展名：只有这些后缀的 args 才会被当作入口文件预检 */
const SCRIPT_EXT_RE = /\.(mjs|cjs|js|ts|jsx|tsx|py|ps1|bat|cmd)$/i;

/**
 * 入口文件预检 —— 找出 args 中指向脚本文件的参数并验证其存在。
 *
 * 常见错误：cwd 设为 'my-app'，args 却写成 ['my-app/server.js']，
 * 子进程会在 cwd 下找不到该文件并以 MODULE_NOT_FOUND 崩溃。
 * 这里提前给出明确提示。
 *
 * @param {{cwd: string, args: string[]}} def
 * @returns {{ok: true} | {ok: false, error: string}}
 */
export function checkEntryFile(def) {
  const args = Array.isArray(def.args) ? def.args : [];
  for (const arg of args) {
    if (typeof arg !== 'string') continue;
    if (arg.startsWith('-')) continue;              // 选项，不检查
    if (arg.includes('=')) continue;                // KEY=VALUE，不检查
    if (!SCRIPT_EXT_RE.test(arg)) continue;         // 不是脚本文件（如包名），跳过
    const resolved = path.resolve(def.cwd, arg);
    if (!fs.existsSync(resolved)) {
      return {
        ok: false,
        error: `入口文件不存在：${arg}（解析为 ${resolved}）。`
          + `请确认路径是相对于工作目录 ${path.basename(def.cwd) || def.cwd} 的。`,
      };
    }
  }
  return { ok: true };
}

export class ServiceManager extends EventEmitter {
  /**
   * @param {{logBus: import('./log-bus.js').LogBus, workspaceRoot: string, onStateChange?: Function}} options
   */
  constructor(options) {
    super();
    this.setMaxListeners(0);
    this.logBus = options.logBus;
    this.workspaceRoot = options.workspaceRoot;
    /** @type {Map<string, ManagedProcess>} */
    this.services = new Map();
    this.shuttingDown = false;
    /** 启动后的自动巡检定时器 —— 退出时必须清掉，否则异步探测会与进程退出竞态 */
    this.pendingInspectTimers = new Set();
  }

  /**
   * 注册 / 覆盖一个服务定义。已运行的实例不会被中断。
   * @param {object} definition 已通过 validateServiceDefinition 的定义
   */
  register(definition) {
    const existing = this.services.get(definition.id);
    if (existing) {
      existing.definition = definition;
      this.emitState(definition.id);
      return existing;
    }
    const managed = new ManagedProcess(definition);
    this.services.set(definition.id, managed);
    this.emitState(definition.id);
    return managed;
  }

  /**
   * 移除服务（若在运行则先停止）。
   */
  async remove(id) {
    const managed = this.services.get(id);
    if (!managed) return false;
    if (managed.running) {
      await this.stop(id);
    }
    this.services.delete(id);
    this.emitState(id);
    return true;
  }

  get(id) {
    return this.services.get(id) || null;
  }

  list() {
    return [...this.services.values()];
  }

  /**
   * 启动服务。
   * @param {string} id
   * @param {{force?: boolean}} [options] force=true 时忽略端口占用告警
   * @returns {Promise<{ok: boolean, status?: string, error?: string, code?: string, pid?: number, portState?: string}>}
   */
  async start(id, options = {}) {
    const managed = this.services.get(id);
    if (!managed) {
      return { ok: false, error: '服务不存在', code: 'service_not_found' };
    }
    if (managed.running) {
      return { ok: false, error: '服务已在运行中', code: 'already_running' };
    }
    if (this.shuttingDown) {
      return { ok: false, error: '总控台正在退出，拒绝启动新服务', code: 'shutting_down' };
    }

    const def = managed.definition;

    if (!ensureDirectoryExists(def.cwd)) {
      return { ok: false, error: `工作目录不存在：${def.cwdRelative || '.'}`, code: 'cwd_missing' };
    }

    // 入口文件预检：args 中第一个形如脚本路径的参数若指向不存在的文件，
    // 提前报错而不是让子进程启动后以 MODULE_NOT_FOUND 崩溃退出
    const entryCheck = checkEntryFile(def);
    if (!entryCheck.ok) {
      return { ok: false, error: entryCheck.error, code: 'entry_missing' };
    }

    // --- 端口预检 ---
    // 先做无副作用的 connect 探测（是否有监听者），
    // 再做一次 bind 探测以识别 Windows 系统保留端口段。
    // 两次探测都在 spawn 之前完成，不会与子进程争抢端口。
    const probe = await probePort(def.port);
    managed.portState = probe.status;
    if (probe.status === 'occupied' && !options.force) {
      return {
        ok: false,
        error: `端口 ${def.port} 已被占用，可能有其他实例在运行`,
        code: 'port_in_use',
        portState: probe.status,
      };
    }
    if (probe.status === 'restricted') {
      return {
        ok: false,
        error: `端口 ${def.port} 被系统保留，无法绑定（请更换端口）`,
        code: 'port_restricted',
        portState: probe.status,
      };
    }
    if (probe.status === 'free') {
      const bind = await probePortBindable(def.port);
      if (bind.status === 'restricted') {
        managed.portState = 'restricted';
        return {
          ok: false,
          error: `端口 ${def.port} 被系统保留，无法绑定（请更换端口）`,
          code: 'port_restricted',
          portState: 'restricted',
        };
      }
    }

    const env = { ...process.env, ...(def.env || {}) };
    if (def.env && def.env.PORT) {
      env.PORT = def.env.PORT;
    }

    let child;
    try {
      child = spawn(def.command, def.args, {
        cwd: def.cwd,
        env,
        shell: false,          // 参数数组化，禁止 shell 解析
        windowsHide: true,
        detached: !IS_WINDOWS, // POSIX 下建立进程组，便于整组回收
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      managed.status = STATUS.CRASHED;
      managed.lastError = err.message;
      this.logSystem(id, `启动失败：${err.message}`);
      this.emitState(id);
      return { ok: false, error: `启动失败：${err.message}`, code: 'spawn_failed' };
    }

    managed.child = child;
    managed.pid = child.pid;
    managed.status = STATUS.STARTING;
    managed.exitCode = null;
    managed.lastError = null;
    managed.startedAt = Date.now();
    managed.stopping = false;
    managed.recentStderr = [];

    this.logSystem(id, `▶ 启动 ${def.command} ${def.args.join(' ')}  (cwd=${def.cwdRelative || '.'}, port=${def.port})`);

    child.on('error', (err) => {
      managed.lastError = err.message;
      managed.status = STATUS.CRASHED;
      this.logSystem(id, `进程错误：${err.message}`, 'error');
      this.emitState(id);
    });

    child.on('spawn', () => {
      managed.status = STATUS.RUNNING;
      this.emitState(id);
    });

    child.on('exit', (code, signal) => {
      managed.exitCode = code;
      managed.child = null;
      managed.pid = null;
      if (managed.stopping) {
        managed.status = STATUS.STOPPED;
        this.logSystem(id, `■ 已停止 (exit=${code ?? 'null'})`);
      } else {
        managed.status = code === 0 ? STATUS.STOPPED : STATUS.CRASHED;
        const how = signal ? `signal=${signal}` : `exit=${code}`;
        // 崩溃时把子进程 stderr 尾部作为失败原因透出，
        // 否则用户只能看到"进程退出(exit=1)"，无从判断是端口占用还是代码错误
        if (code !== 0) {
          const detail = managed.recentStderr.slice(-3).join(' ⏎ ').trim();
          managed.lastError = detail
            ? `进程退出 (${how})：${detail}`
            : `进程退出 (${how})`;
          this.logSystem(id, `✖ ${managed.lastError}`, 'error');
        } else {
          managed.lastError = null;
          this.logSystem(id, `✖ 进程退出 (${how})`, 'info');
        }
      }
      managed.stopping = false;
      managed.health = null;
      this.emitState(id);
    });

    this.pipeStream(child.stdout, id, 'stdout');
    this.pipeStream(child.stderr, id, 'stderr');

    this.emitState(id);

    // 启动后自动巡检一次：刷新端口占用与健康灯，避免停留在"端口空闲"的旧值
    const timer = setTimeout(() => {
      this.pendingInspectTimers.delete(timer);
      this.inspect(id).catch(() => { /* 巡检失败不影响主流程 */ });
    }, 1200);
    if (typeof timer.unref === 'function') timer.unref();
    this.pendingInspectTimers.add(timer);

    return { ok: true, pid: child.pid, portState: probe.status };
  }

  /**
   * 停止服务。
   * @param {string} id
   * @param {{timeoutMs?: number}} [options]
   */
  async stop(id, options = {}) {
    const managed = this.services.get(id);
    if (!managed) {
      return { ok: false, error: '服务不存在', code: 'service_not_found' };
    }
    if (!managed.child) {
      managed.status = STATUS.STOPPED;
      this.emitState(id);
      return { ok: true, alreadyStopped: true };
    }

    const timeoutMs = options.timeoutMs || 5000;
    managed.stopping = true;
    managed.status = STATUS.STOPPING;
    this.emitState(id);

    const child = managed.child;
    const pid = child.pid;

    const exited = new Promise((resolve) => {
      child.once('exit', () => resolve(true));
      setTimeout(() => resolve(false), timeoutMs);
    });

    try {
      if (IS_WINDOWS) {
        // 终结整棵进程树：python server.py 派生的 yt-dlp/ffmpeg 等孙进程一并回收
        await new Promise((resolve) => {
          const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => {
            try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
            resolve();
          });
          killer.on('exit', resolve);
        });
      } else {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
        }
      }
    } catch (err) {
      this.logSystem(id, `停止时出错：${err.message}`, 'error');
    }

    const ok = await exited;
    if (!ok) {
      // 兜底强杀
      try { child.kill('SIGKILL'); } catch { /* noop */ }
    }

    managed.child = null;
    managed.pid = null;
    managed.status = STATUS.STOPPED;
    managed.health = null;
    this.emitState(id);
    return { ok: true };
  }

  /**
   * 重启服务。
   */
  async restart(id, options = {}) {
    const managed = this.services.get(id);
    if (!managed) {
      return { ok: false, error: '服务不存在', code: 'service_not_found' };
    }
    if (managed.running) {
      await this.stop(id, options);
    }
    return this.start(id, options);
  }

  /**
   * 巡检：端口状态 + 健康状态。
   * @param {string} id
   */
  async inspect(id) {
    const managed = this.services.get(id);
    if (!managed) {
      return { ok: false, error: '服务不存在', code: 'service_not_found' };
    }
    const def = managed.definition;
    // 无副作用探测：仅 connect，不 bind，避免干扰正在运行的服务
    const probe = await probePort(def.port);
    let portState = probe.status;
    let portDetail = probe.detail;

    if (portState === 'free' && managed.status !== STATUS.RUNNING) {
      // 仅在服务未运行时才做 bind 探测：
      // 运行中的服务若尚未完成监听，此刻 bind 会把端口推入 TIME_WAIT，
      // 反而让子进程 listen 失败。系统保留段在启动前已被 start() 拦截并记录。
      const bind = await probePortBindable(def.port);
      if (bind.status === 'restricted') {
        portState = 'restricted';
        portDetail = bind.detail;
      }
    }

    managed.portState = portState;

    const health = await checkHealth({ port: def.port, path: def.healthPath });
    managed.health = health;
    this.emitState(id);

    return {
      ok: true,
      portState,
      portDetail,
      health,
    };
  }

  /**
   * 巡检全部服务。
   */
  async inspectAll() {
    const results = [];
    for (const managed of this.services.values()) {
      results.push(await this.inspect(managed.definition.id));
    }
    return results;
  }

  /**
   * 停止全部服务（总控台退出时调用）。
   */
  async stopAll() {
    this.shuttingDown = true;
    // 取消所有待执行的自动巡检：它们会在进程退出时触发异步网络探测，
    // 与 libuv 关闭句柄竞态，Windows 上表现为
    // "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)"
    for (const timer of this.pendingInspectTimers) {
      clearTimeout(timer);
    }
    this.pendingInspectTimers.clear();

    const tasks = [];
    for (const managed of this.services.values()) {
      if (managed.child) {
        tasks.push(this.stop(managed.definition.id).catch(() => undefined));
      }
    }
    await Promise.all(tasks);
    return tasks.length;
  }

  /**
   * 同步强制回收（process.on('exit') 兜底，防止孤儿进程残留）。
   * @returns {number} 回收的进程数
   */
  killAllSync() {
    let killed = 0;
    for (const managed of this.services.values()) {
      const pid = managed.pid;
      if (!pid) continue;
      // 标记为"主动停止"，否则随后异步到达的 exit 事件会把状态改写成 crashed
      managed.stopping = true;
      try {
        if (IS_WINDOWS) {
          spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); }
        }
        killed += 1;
      } catch { /* 进程可能已自行退出 */ }
      managed.pid = null;
      managed.child = null;
      managed.status = STATUS.STOPPED;
    }
    return killed;
  }

  /**
   * 采集一个流的每一行并推入日志总线。
   */
  pipeStream(stream, serviceId, kind) {
    if (!stream) return;
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (kind === 'stderr') {
        const managed = this.services.get(serviceId);
        if (managed) managed.pushStderr(line);
      }
      this.logBus.push({ serviceId, stream: kind, level: kind === 'stderr' ? 'error' : 'info', text: line });
    });
    rl.on('error', () => { /* 忽略流错误 */ });
  }

  logSystem(serviceId, text, level = 'system') {
    this.logBus.push({ serviceId, stream: 'system', level, text });
  }

  emitState(id) {
    this.emit('state', this.getState(id));
  }

  /**
   * 汇总单个服务的完整状态。
   */
  getState(id) {
    const managed = this.services.get(id);
    if (!managed) return null;
    const def = managed.definition;
    return {
      id: def.id,
      name: def.name,
      command: def.command,
      args: def.args,
      cwd: def.cwdRelative || '.',
      port: def.port,
      healthPath: def.healthPath,
      openPath: def.openPath,
      description: def.description,
      env: def.env,
      status: managed.status,
      pid: managed.pid,
      startedAt: managed.startedAt,
      exitCode: managed.exitCode,
      lastError: managed.lastError,
      portState: managed.portState,
      health: managed.health,
    };
  }

  /**
   * 汇总全部服务状态。
   */
  getAllStates() {
    return this.list().map((managed) => this.getState(managed.definition.id));
  }
}

export { IS_WINDOWS };
export const __internal = { path };
