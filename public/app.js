/**
 * app.js — 总控台前端逻辑（原生 ES Module，无框架）
 *
 * 职责：
 *   - 轮询/刷新服务状态并渲染卡片
 *   - 派发生命周期操作（启动/停止/重启/打开/巡检）
 *   - 通过 SSE 接收实时日志，做过滤与自动滚动
 *   - 服务定义的增删改（抽屉表单）
 */

const $ = (id) => document.getElementById(id);

const state = {
  services: [],
  logs: [],
  /** 已见过的日志序号（服务端每条日志带唯一 seq），用于跨来源去重 */
  seenSeq: new Set(),
  stats: { rendered: 0, appended: 0, dupSkipped: 0, initialCount: -1, sseEvents: 0 },
  logFilterService: 'all',
  logKeyword: '',
  autoScroll: true,
  userScrolledUp: false,
  theme: localStorage.getItem('launchpad-theme') || 'dark',
  editingId: null,
  eventSource: null,
  sseConnected: false,
};

const LOG_CAPACITY = 1500;

/* ============================================================
   工具
   ============================================================ */
const STATUS_TEXT = {
  stopped: '已停止',
  starting: '启动中',
  running: '运行中',
  stopping: '停止中',
  crashed: '已崩溃',
};

const PORT_TEXT = {
  free: '空闲',
  occupied: '已占用',
  restricted: '系统保留',
  invalid: '端口非法',
  unknown: '未知',
};

function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtDuration(ms) {
  if (!ms || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function esc(text) {
  const div = document.createElement('div');
  div.textContent = String(text ?? '');
  return div.innerHTML;
}

/* ============================================================
   Toast
   ============================================================ */
function toast(message, kind = 'info', ttl = 4200) {
  const host = $('toasts');
  const el = document.createElement('div');
  el.className = `toast toast--${kind}`;
  const mark = document.createElement('span');
  mark.className = 'toast__mark';
  const text = document.createElement('span');
  text.textContent = message;
  el.append(mark, text);
  host.appendChild(el);
  setTimeout(() => {
    el.classList.add('is-out');
    setTimeout(() => el.remove(), 220);
  }, ttl);
}

/* ============================================================
   API
   ============================================================ */
async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let payload = null;
  try { payload = await res.json(); } catch { payload = null; }
  if (!res.ok) {
    const message = payload?.message || payload?.error || `请求失败（HTTP ${res.status}）`;
    const err = new Error(message);
    err.code = payload?.error;
    err.details = payload?.details;
    throw err;
  }
  return payload;
}

/* ============================================================
   渲染：服务卡片
   ============================================================ */
function serviceCard(svc) {
  const card = document.createElement('article');
  card.className = `svc-card is-${svc.status}`;
  card.dataset.id = svc.id;

  const running = svc.status === 'running';
  const busy = svc.status === 'starting' || svc.status === 'stopping';

  // --- 头部 ---
  const head = document.createElement('div');
  head.className = 'svc-card__head';

  const lamp = document.createElement('span');
  lamp.className = 'svc-card__lamp';
  lamp.title = STATUS_TEXT[svc.status] || svc.status;

  const titles = document.createElement('div');
  titles.className = 'svc-card__titles';

  const name = document.createElement('div');
  name.className = 'svc-card__name';
  name.textContent = svc.name;

  const desc = document.createElement('div');
  desc.className = 'svc-card__desc';
  desc.textContent = svc.description || '';

  titles.append(name, desc);
  head.append(lamp, titles);

  // 编辑按钮
  const edit = document.createElement('button');
  edit.className = 'svc-card__edit';
  edit.type = 'button';
  edit.title = '编辑服务定义';
  edit.setAttribute('aria-label', `编辑 ${svc.name}`);
  edit.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M11.7 1.6a1.6 1.6 0 0 1 2.3 2.3l-.8.8-2.3-2.3zM10.2 3.1l2.3 2.3-6.6 6.6-3 .7.7-3z"/></svg>';
  edit.addEventListener('click', () => openDrawer(svc.id));

  // --- 元信息 ---
  const meta = document.createElement('div');
  meta.className = 'svc-card__meta';

  meta.appendChild(chip(`:${svc.port}`, 'chip--port'));
  meta.appendChild(chip(STATUS_TEXT[svc.status] || svc.status,
    running ? 'chip--ok' : svc.status === 'crashed' ? 'chip--err' : busy ? 'chip--warn' : 'chip--muted'));

  if (svc.portState && svc.portState !== 'unknown') {
    const portEl = chip(PORT_TEXT[svc.portState] || svc.portState,
      svc.portState === 'occupied' ? 'chip--warn' : svc.portState === 'free' ? 'chip--muted' : 'chip--err');
    portEl.title = `端口 ${svc.port} 当前状态：${PORT_TEXT[svc.portState] || svc.portState}`;
    meta.appendChild(portEl);
  }

  if (svc.health) {
    const healthy = svc.health.ok;
    const el = chip(healthy ? `健康 ${svc.health.latencyMs}ms` : '未响应',
      healthy ? 'chip--ok' : 'chip--err');
    el.title = healthy ? `HTTP ${svc.health.status} · ${svc.health.latencyMs}ms`
      : `健康检查失败：${svc.health.error || '未知原因'}`;
    meta.appendChild(el);
  }

  if (svc.pid) {
    const pidEl = chip(running && svc.startedAt
      ? `PID ${svc.pid} · ${fmtDuration(Date.now() - svc.startedAt)}`
      : `PID ${svc.pid}`, 'chip--muted');
    pidEl.title = running && svc.startedAt ? `进程 ${svc.pid}，已运行 ${fmtDuration(Date.now() - svc.startedAt)}` : `进程 ${svc.pid}`;
    meta.appendChild(pidEl);
  }

  // --- 命令行 ---
  const cmd = document.createElement('div');
  cmd.className = 'svc-card__cmd';
  cmd.title = `${svc.command} ${svc.args.join(' ')}  (cwd: ${svc.cwd})`;
  cmd.innerHTML = `<b>${esc(svc.command)}</b> ${esc(svc.args.join(' '))}`;

  // --- 失败原因（崩溃时透出子进程 stderr 尾部） ---
  let errorNote = null;
  if (svc.status === 'crashed' && svc.lastError) {
    errorNote = document.createElement('div');
    errorNote.className = 'svc-card__error';
    errorNote.textContent = svc.lastError;
    errorNote.title = svc.lastError;
  }

  // --- 操作 ---
  const actions = document.createElement('div');
  actions.className = 'svc-card__actions';

  const startBtn = actionButton('启动', running || busy, () => act(svc.id, 'start'));
  const stopBtn = actionButton('停止', !running && !busy, () => act(svc.id, 'stop'));
  const restartBtn = actionButton('重启', busy, () => act(svc.id, 'restart'));
  const openBtn = actionButton('打开', false, () => openBrowser(svc.id));
  openBtn.classList.add('btn--ghost');

  actions.append(startBtn, stopBtn, restartBtn, openBtn);

  card.append(head, edit, meta, cmd);
  if (errorNote) card.appendChild(errorNote);
  card.appendChild(actions);
  return card;
}

function chip(text, extraClass = '') {
  const el = document.createElement('span');
  el.className = `chip ${extraClass}`.trim();
  el.textContent = text;
  return el;
}

function actionButton(label, disabled, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn--sm';
  btn.textContent = label;
  btn.disabled = Boolean(disabled);
  btn.addEventListener('click', onClick);
  return btn;
}

function renderServices() {
  const grid = $('services-grid');
  grid.textContent = '';

  if (!state.services.length) {
    grid.appendChild(emptyState());
    $('svc-count').textContent = '0';
    return;
  }

  for (const svc of state.services) {
    grid.appendChild(serviceCard(svc));
  }
  $('svc-count').textContent = String(state.services.length);
}

function emptyState() {
  const box = document.createElement('div');
  box.className = 'empty-state';
  box.innerHTML = `
    <svg viewBox="0 0 48 48" width="42" height="42" aria-hidden="true">
      <rect x="6" y="9" width="36" height="30" rx="5" fill="none" stroke="currentColor" stroke-width="2"/>
      <path d="M17 20l-4 4 4 4M31 20l4 4-4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
    <strong>还没有纳管任何服务</strong>
    <p>点击右上角「新增服务」，把工作区里的本地服务加进来，就能一键启停并实时看日志。</p>`;
  const btn = document.createElement('button');
  btn.className = 'btn btn--primary';
  btn.textContent = '新增服务';
  btn.addEventListener('click', () => openDrawer(null));
  box.appendChild(btn);
  return box;
}

/* ============================================================
   状态刷新
   ============================================================ */
async function refreshState() {
  try {
    const data = await api('/api/state');
    state.services = data.services || [];
    $('workspace-path').textContent = data.workspaceRoot || '';
    $('workspace-path').title = data.workspaceRoot || '';
    renderServices();
    syncServiceFilter();
  } catch (err) {
    toast(`状态刷新失败：${err.message}`, 'err');
  }
}

async function act(id, action) {
  const svc = state.services.find((s) => s.id === id);
  try {
    if (action === 'start') {
      await api(`/api/services/${encodeURIComponent(id)}/start`, { method: 'POST', body: {} });
      toast(`「${svc?.name || id}」已启动`, 'ok');
    } else if (action === 'stop') {
      await api(`/api/services/${encodeURIComponent(id)}/stop`, { method: 'POST', body: {} });
      toast(`「${svc?.name || id}」已停止`, 'ok');
    } else if (action === 'restart') {
      await api(`/api/services/${encodeURIComponent(id)}/restart`, { method: 'POST', body: {} });
      toast(`「${svc?.name || id}」已重启`, 'ok');
    }
  } catch (err) {
    if (err.code === 'port_in_use' || err.code === 'port_restricted') {
      toast(`${err.message}`, 'warn', 6000);
    } else {
      toast(`操作失败：${err.message}`, 'err', 6000);
    }
  }
  await refreshState();
}

async function openBrowser(id) {
  try {
    const res = await api(`/api/services/${encodeURIComponent(id)}/open`, { method: 'POST', body: {} });
    toast(`已在浏览器打开 ${res.url}`, 'ok');
  } catch (err) {
    toast(`打开失败：${err.message}`, 'err');
  }
}

/* ============================================================
   日志：过滤 + 渲染
   ============================================================ */
function matchFilter(entry) {
  if (state.logFilterService !== 'all' && entry.serviceId !== state.logFilterService) {
    return false;
  }
  if (state.logKeyword) {
    const kw = state.logKeyword.toLowerCase();
    if (!entry.text.toLowerCase().includes(kw)) return false;
  }
  return true;
}

/** 日志流是否已经贴到底部 */
function isAtBottom() {
  const stream = $('log-stream');
  if (!stream) return true;
  return stream.scrollHeight - stream.scrollTop - stream.clientHeight < 32;
}

function renderLogs() {
  const stream = $('log-stream');
  state.stats.rendered += 1;
  for (const entry of state.logs) {
    if (entry.seq !== undefined) state.seenSeq.add(entry.seq);
  }
  const visible = state.logs.filter(matchFilter);

  $('log-count').textContent = String(visible.length);

  if (!visible.length) {
    stream.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    empty.textContent = state.logs.length
      ? '当前过滤条件下没有匹配的日志'
      : '等待子进程输出日志…';
    stream.appendChild(empty);
    $('log-hint').textContent = state.logs.length
      ? `共 ${state.logs.length} 条 · 命中 0 条`
      : 'SSE 已连接，等待日志…';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const entry of visible) {
    frag.appendChild(logRow(entry));
  }
  stream.textContent = '';
  stream.appendChild(frag);

  $('log-hint').textContent = `共 ${state.logs.length} 条 · 命中 ${visible.length} 条`;
  // 重新渲染后回到顶部，避免只看到尾部半行
  stream.scrollTop = 0;
  state.userScrolledUp = false;
  $('btn-resume-scroll').hidden = true;
}

function logRow(entry) {
  const row = document.createElement('div');
  const isError = entry.level === 'error' || entry.stream === 'stderr';
  let classes = 'log-row';
  if (entry.stream === 'stderr') classes += ' log-row--stderr';
  else if (entry.stream === 'system') {
    classes += ' log-row--system';
    if (isError) classes += ' is-error';
  }
  row.className = classes;

  const time = document.createElement('span');
  time.className = 'log-row__time';
  time.textContent = fmtTime(entry.ts);

  const svc = document.createElement('span');
  svc.className = 'log-row__svc';
  svc.textContent = entry.serviceId;

  const text = document.createElement('span');
  text.className = 'log-row__text';
  text.textContent = entry.text;

  row.append(time, svc, text);
  return row;
}

function appendLog(entry) {
  // 跨来源去重：初始 /api/logs 拉取与 SSE 历史补发可能覆盖同一批日志
  if (entry && entry.seq !== undefined) {
    if (state.seenSeq.has(entry.seq)) {
      state.stats.dupSkipped += 1;
      return;
    }
    state.seenSeq.add(entry.seq);
  }
  state.stats.appended += 1;
  state.logs.push(entry);
  if (state.logs.length > LOG_CAPACITY) {
    state.logs.splice(0, state.logs.length - LOG_CAPACITY);
  }
  if (!matchFilter(entry)) return;

  const stream = $('log-stream');
  // 仅当用户本就贴在底部时才跟随；否则保持当前阅读位置
  const stick = state.autoScroll && isAtBottom();

  const emptyEl = stream.querySelector('.log-empty');
  if (emptyEl) emptyEl.remove();

  stream.appendChild(logRow(entry));
  const hits = state.logs.filter(matchFilter).length;
  $('log-count').textContent = String(hits);
  $('log-hint').textContent = `共 ${state.logs.length} 条 · 命中 ${hits} 条`;

  while (stream.childElementCount > LOG_CAPACITY) {
    stream.removeChild(stream.firstElementChild);
  }
  if (stick) {
    stream.scrollTop = stream.scrollHeight;
  }
}

/* ============================================================
   SSE
   ============================================================ */
function connectSse() {
  if (state.eventSource) state.eventSource.close();
  const es = new EventSource('/api/events');
  state.eventSource = es;

  es.addEventListener('open', () => {
    state.sseConnected = true;
    $('sse-dot').classList.add('is-live');
    $('sse-dot').classList.remove('is-down');
  });

  es.addEventListener('log', (event) => {
    try {
      state.stats.sseEvents += 1;
      appendLog(JSON.parse(event.data));
    } catch { /* 忽略坏包 */ }
  });

  es.addEventListener('error', () => {
    state.sseConnected = false;
    $('sse-dot').classList.remove('is-live');
    $('sse-dot').classList.add('is-down');
    // EventSource 自带重连，无需额外处理
  });
}

/* ============================================================
   抽屉 / 表单
   ============================================================ */
function openDrawer(id) {
  state.editingId = id;
  const svc = id ? state.services.find((s) => s.id === id) : null;
  $('drawer-title').textContent = svc ? `编辑「${svc.name}」` : '新增服务';
  $('btn-delete').hidden = !svc;
  $('form-error').hidden = true;

  $('f-id').value = svc?.id || '';
  $('f-name').value = svc?.name || '';
  $('f-command').value = svc?.command || 'node';
  $('f-port').value = svc?.port ?? '';
  $('f-args').value = (svc?.args || []).join('\n');
  $('f-cwd').value = svc?.cwd || '';
  $('f-healthPath').value = svc?.healthPath || '/';
  $('f-openPath').value = svc?.openPath || '/';
  $('f-description').value = svc?.description || '';
  $('f-env').value = Object.entries(svc?.env || {}).map(([k, v]) => `${k}=${v}`).join('\n');

  $('f-id').readOnly = Boolean(svc);
  $('drawer').hidden = false;
  $('drawer-backdrop').hidden = false;
  setTimeout(() => (svc ? $('f-name') : $('f-id')).focus(), 40);
}

function closeDrawer() {
  $('drawer').hidden = true;
  $('drawer-backdrop').hidden = true;
  state.editingId = null;
}

function parseLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

async function submitForm(event) {
  event.preventDefault();
  const errBox = $('form-error');
  errBox.hidden = true;

  const args = parseLines($('f-args').value);
  const env = {};
  for (const line of parseLines($('f-env').value)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }

  const payload = {
    id: $('f-id').value.trim(),
    name: $('f-name').value.trim(),
    command: $('f-command').value.trim(),
    args,
    cwd: $('f-cwd').value.trim() || '.',
    port: Number($('f-port').value),
    healthPath: $('f-healthPath').value.trim() || '/',
    openPath: $('f-openPath').value.trim() || '/',
    description: $('f-description').value.trim(),
    env,
  };

  const editing = state.editingId;
  try {
    if (editing) {
      await api(`/api/services/${encodeURIComponent(editing)}`, { method: 'PUT', body: payload });
      toast(`「${payload.name || editing}」已更新`, 'ok');
    } else {
      await api('/api/services', { method: 'POST', body: payload });
      toast(`「${payload.name || payload.id}」已纳管`, 'ok');
    }
    closeDrawer();
    await refreshState();
  } catch (err) {
    const details = Array.isArray(err.details) ? err.details : [];
    errBox.textContent = details.length ? `${err.message}\n· ${details.join('\n· ')}` : err.message;
    errBox.hidden = false;
  }
}

async function deleteService() {
  const id = state.editingId;
  if (!id) return;
  if (!confirm(`确定删除服务「${id}」？若正在运行会先停止它。`)) return;
  try {
    await api(`/api/services/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast(`「${id}」已删除`, 'ok');
    closeDrawer();
    await refreshState();
  } catch (err) {
    toast(`删除失败：${err.message}`, 'err');
  }
}

/* ============================================================
   服务筛选下拉
   ============================================================ */
function syncServiceFilter() {
  const select = $('log-service-filter');
  const current = state.logFilterService;
  const ids = state.services.map((s) => s.id);
  const wanted = ['all', ...ids].join(',');
  const currentIds = [...select.options].map((o) => o.value).join(',');
  if (wanted === currentIds) return;

  select.textContent = '';
  const all = document.createElement('option');
  all.value = 'all';
  all.textContent = '全部服务';
  select.appendChild(all);
  for (const svc of state.services) {
    const opt = document.createElement('option');
    opt.value = svc.id;
    opt.textContent = svc.name;
    select.appendChild(opt);
  }
  state.logFilterService = ids.includes(current) ? current : 'all';
  select.value = state.logFilterService;
}

/* ============================================================
   主题
   ============================================================ */
function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('launchpad-theme', theme);
}

/* ============================================================
   事件绑定
   ============================================================ */
function bindEvents() {
  $('btn-theme').addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  });

  $('btn-add').addEventListener('click', () => openDrawer(null));
  $('drawer-close').addEventListener('click', closeDrawer);
  $('btn-cancel').addEventListener('click', closeDrawer);
  $('drawer-backdrop').addEventListener('click', closeDrawer);
  $('btn-delete').addEventListener('click', deleteService);
  $('service-form').addEventListener('submit', submitForm);

  $('btn-start-all').addEventListener('click', async () => {
    const stopped = state.services.filter((s) => s.status === 'stopped' || s.status === 'crashed');
    if (!stopped.length) return toast('没有需要启动的服务', 'warn');
    for (const svc of stopped) {
      try {
        await api(`/api/services/${encodeURIComponent(svc.id)}/start`, { method: 'POST', body: {} });
      } catch (err) {
        toast(`「${svc.name}」启动失败：${err.message}`, 'err', 6000);
      }
    }
    toast(`已尝试启动 ${stopped.length} 个服务`, 'ok');
    await refreshState();
  });

  $('btn-stop-all').addEventListener('click', async () => {
    const running = state.services.filter((s) => s.status === 'running' || s.status === 'starting');
    if (!running.length) return toast('没有运行中的服务', 'warn');
    for (const svc of running) {
      try {
        await api(`/api/services/${encodeURIComponent(svc.id)}/stop`, { method: 'POST', body: {} });
      } catch (err) {
        toast(`「${svc.name}」停止失败：${err.message}`, 'err');
      }
    }
    toast(`已停止 ${running.length} 个服务`, 'ok');
    await refreshState();
  });

  $('btn-inspect-all').addEventListener('click', async () => {
    try {
      await api('/api/inspect-all', { method: 'POST', body: {} });
      const healthy = state.services.filter((s) => s.health?.ok).length;
      toast(`巡检完成：${healthy}/${state.services.length} 健康`, healthy === state.services.length ? 'ok' : 'warn');
    } catch (err) {
      toast(`巡检失败：${err.message}`, 'err');
    }
    await refreshState();
  });

  $('log-service-filter').addEventListener('change', (e) => {
    state.logFilterService = e.target.value;
    renderLogs();
  });

  let keywordTimer = null;
  $('log-keyword').addEventListener('input', (e) => {
    clearTimeout(keywordTimer);
    keywordTimer = setTimeout(() => {
      state.logKeyword = e.target.value.trim();
      renderLogs();
    }, 140);
  });

  $('log-autoscroll').addEventListener('change', (e) => {
    state.autoScroll = e.target.checked;
    if (state.autoScroll && isAtBottom()) {
      const stream = $('log-stream');
      stream.scrollTop = stream.scrollHeight;
    }
  });

  $('btn-clear-logs').addEventListener('click', () => {
    state.logs = [];
    renderLogs();
    toast('已清空日志视图', 'ok', 2000);
  });

  $('btn-resume-scroll').addEventListener('click', () => {
    state.userScrolledUp = false;
    const stream = $('log-stream');
    stream.scrollTop = stream.scrollHeight;
    $('btn-resume-scroll').hidden = true;
  });

  // 滚动时检测用户是否已离开底部
  const stream = $('log-stream');
  stream.addEventListener('scroll', () => {
    const up = !isAtBottom();
    if (up !== state.userScrolledUp) {
      state.userScrolledUp = up;
      $('btn-resume-scroll').hidden = !up;
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('drawer').hidden) closeDrawer();
  });

  $('btn-shutdown').addEventListener('click', async () => {
    const running = state.services.filter((s) => s.status === 'running' || s.status === 'starting');
    const msg = running.length
      ? `退出总控台会一并停止 ${running.length} 个正在运行的服务，确定吗？`
      : '确定退出总控台吗？';
    if (!confirm(msg)) return;
    try {
      await api('/api/shutdown', { method: 'POST', body: {} });
      toast('总控台正在退出，受管进程将被回收…', 'warn', 4000);
      document.body.classList.add('is-shutting-down');
    } catch (err) {
      toast(`退出失败：${err.message}`, 'err');
    }
  });
}

/* ============================================================
   启动
   ============================================================ */
async function main() {
  applyTheme(state.theme);
  bindEvents();
  await refreshState();

  // 历史日志：先拉一次，再接 SSE（避免遗漏）
  try {
    const data = await api('/api/logs?limit=300');
    state.logs = data.logs || [];
    state.stats.initialCount = state.logs.length;
  } catch (err) {
    state.stats.initialCount = -2;
  }
  renderLogs();
  connectSse();

  // 状态轮询（端口/健康由用户手动触发巡检，这里只刷新进程状态）
  setInterval(refreshState, 4000);
}

main().catch((err) => {
  toast(`初始化失败：${err.message}`, 'err', 8000);
});

// 暴露内部状态，便于自动化视觉巡检脚本读取日志统计
window.__launchpad = state;
