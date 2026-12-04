# Dev Launchpad — 本地项目总控启动台 · 架构设计

> 版本 1.0 · 目标运行环境：Windows 11 + Node.js ≥ 18.17（实测 v24.15.0）

---

## 1. 目标与非目标

### 1.1 目标

提供一个**零重型依赖**（仅 Node.js 标准库）的本地"总控台"，把当前工作区内多个互不相干的本地服务统一纳管：

| 能力 | 说明 |
| --- | --- |
| 一键启停 | 单个服务 / 全部服务的 `启动`、`停止`、`重启` |
| 端口巡检 | 实时探测端口是空闲、被占用、还是系统保留段（EACCES） |
| 健康巡检 | HTTP 探活，绿/红灯展示，附响应延迟 |
| 浏览器直达 | 一键在新标签打开服务首页 |
| 自定义纳管 | 页面上增删改服务定义，无需改代码 |
| 实时日志 | SSE 推送每个子进程 stdout/stderr，支持过滤/清空/自动滚动 |
| 无孤儿 | 退出总控台时优雅回收所有受管子进程 |

### 1.2 非目标

- 不做容器编排、不做跨主机调度、不做云端隧道。
- 不做日志落盘与历史检索（仅内存环形缓冲，重启即清空）。
- 不做权限体系（本地单机工具，绑定 `127.0.0.1` 即安全边界）。

---

## 2. 总体架构

```
┌──────────────────────────────────────────────────────────────────┐
│                       浏览器 (127.0.0.1:8790)                     │
│  ┌────────────┐  ┌──────────────────────────────────────────┐   │
│  │ 服务卡片区 │  │  日志面板 (SSE 实时流 / 过滤 / 清空)      │   │
│  │ 绿灯·红灯  │  │  stderr 行高亮 · 自动滚动                 │   │
│  └────────────┘  └──────────────────────────────────────────┘   │
└───────────┬──────────────────────────────▲──────────────────────┘
            │ REST (fetch)                  │ SSE (text/event-stream)
┌───────────▼──────────────────────────────┴──────────────────────┐
│                     Dev Launchpad Node 服务                       │
│  ┌────────────┐  ┌──────────────┐  ┌────────────────────────┐   │
│  │ api.js     │→ │ security.js  │→ │ ServiceManager         │   │
│  │ 路由/边界  │  │ 校验/白名单  │  │ spawn/stop/restart     │   │
│  └────────────┘  └──────────────┘  └───────────┬────────────┘   │
│        │                                        │ stdout/stderr  │
│        │                          ┌─────────────▼────────────┐   │
│        │                          │ LogBus (环形缓冲 + 广播)   │   │
│        │                          └─────────────┬────────────┘   │
│        │                                        │                │
│  ┌─────▼────────┐  ┌────────────────────────────▼────────────┐   │
│  │ port.js      │  │ sse.js (心跳 15s / 断线清理)            │   │
│  │ 探测 + 探活 │  └─────────────────────────────────────────┘   │
│  └──────────────┘                                              │
└────────────────────────────────────────────────────────────────┘
                            │ spawn (shell:false, argv 数组)
                            ▼
   ┌──────────────┐  ┌────────────────┐  ┌────────────────────┐
   │ showcase     │  │ model-arena    │  │ video-downloader   │
   │ server.mjs   │  │ server/index.js│  │ server.py          │
   │ :8123        │  │ :8088          │  │ :8765              │
   └──────────────┘  └────────────────┘  └────────────────────┘
```

### 2.1 模块职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `src/server.js` | 进程入口：装配各模块、绑定 `127.0.0.1`、注册信号处理器、优雅退出 | 全部 |
| `src/config.js` | 读取 `services.json`、解析工作区根目录、默认服务定义 | — |
| `src/security.js` | 服务定义 schema 校验、工作区白名单、命令参数化、shell 元字符拦截 | — |
| `src/port.js` | 端口占用探测（无副作用 connect / bind 双阶段）、HTTP 健康探活 | — |
| `src/log-bus.js` | 日志环形缓冲（默认 2000 条）、事件订阅广播 | — |
| `src/service-manager.js` | 子进程生命周期：spawn / 优雅停止 / 强制回收 / 状态机 | `log-bus` |
| `src/api.js` | REST 路由分发 + JSON 边界校验 + 错误码映射 | `service-manager` `port` `security` |
| `src/sse.js` | SSE 连接管理：握手、心跳、客户端断开回收 | `log-bus` |
| `public/*` | 前端 SPA（原生 JS，无框架） | REST + SSE |

---

## 3. 数据模型

### 3.1 服务定义（ServiceDefinition）

```jsonc
{
  "id": "showcase",              // ^[a-z0-9][a-z0-9_-]{1,31}$，唯一
  "name": "作品展厅",             // ≤ 40 字符
  "command": "node",             // 白名单裸命令名，见 §5.2
  "args": ["showcase-tools/server.mjs"],  // argv 数组，元素 ≤ 200 字符
  "cwd": "showcase-tools",       // 相对工作区根，必须落在白名单目录内
  "port": 8123,                  // 1..65535
  "healthPath": "/index.html",   // 必须以 "/" 开头
  "openPath": "/",               // 浏览器打开的路径
  "env": { "PORT": "8123" },     // 可选，键名 ^_[A-Z0-9_]+$
  "description": "展厅静态站点",   // 可选
  "managed": true                // 是否默认纳管
}
```

### 3.2 运行时状态（RuntimeState）

```jsonc
{
  "id": "showcase",
  "status": "running",           // stopped | starting | running | stopping | crashed
  "pid": 32952,
  "portState": "occupied",       // free | occupied | restricted | unknown
  "health": { "ok": true, "status": 200, "latencyMs": 12, "checkedAt": 1730000000000 },
  "startedAt": 1730000000000,
  "exitCode": null,
  "lastError": null
}
```

### 3.3 日志事件（LogEvent）

```jsonc
{
  "ts": 1730000000000,           // epoch ms
  "serviceId": "showcase",
  "stream": "stdout",            // stdout | stderr | system
  "level": "info",               // info | error | system
  "text": "➜ Local: http://127.0.0.1:8123/"
}
```

---

## 4. 关键流程

### 4.1 启动一个服务

```
POST /api/services/:id/start
  → ServiceManager.start(id)
      → 校验定义仍然合法（防御性二次校验）
      → 探测端口：若 occupied 且非本进程占用 → 标记 conflict，允许 --force 覆盖
      → spawn(command, args, { cwd, env, shell:false, detached:!win32 })
      → 注册 pid，状态 starting
      → readline 逐行解析 stdout / stderr → LogBus.push()
      → 状态 running；监听 'exit' → 状态 crashed/stopped + 写入退出日志
```

### 4.2 停止一个服务（优雅优先）

```
ServiceManager.stop(id)
  → 状态 stopping
  → Windows: spawn('taskkill', ['/pid', pid, '/T', '/F'])  // 树形强杀，回收孙进程
    POSIX : process.kill(-pid, 'SIGTERM') → 3s 宽限 → SIGKILL
  → 等待 'exit' 事件（含超时兜底 5s）
  → 状态 stopped
```

> **为什么 Windows 用 `taskkill /T`**：Node 的 `child.kill()` 只终止直接子进程，
> 而 `python server.py` 内部还会派生 `yt-dlp`/`ffmpeg` 等孙进程，
> 单杀父进程会留下监听端口的孤儿。`/T` 终结整个进程树。

### 4.2.1 崩溃归因（lastError）

子进程非零退出时，仅有 `exit=1` 无法定位问题。因此每个受管实例保留最近 12 行 stderr，
退出时取尾部 3 行拼进 `lastError`：

```
✖ 进程退出 (exit=1)：MODULE_NOT_FOUND ⏎ Cannot find module … ⏎ requireStack: []
```

该字段会直接显示在服务卡片上（红框），让「启动即崩溃」在界面上自解释。

### 4.2.2 入口文件预检

`args` 中的脚本路径是**相对 `cwd`** 解析的。常见错误是 `cwd` 指向子目录、
`args` 却写成相对工作区根的路径（如 `cwd=showcase-tools` + `args=['showcase-tools/server.mjs']`），
子进程会以 `MODULE_NOT_FOUND` 崩溃。

因此 `start()` 在 spawn 之前扫描 `args` 中形如脚本文件的参数
（`.mjs/.cjs/.js/.ts/.jsx/.tsx/.py/.ps1/.bat/.cmd`），解析后不存在则直接返回
`entry_missing` 并提示"路径是相对于工作目录 X 的"，避免浪费一次崩溃。

### 4.3 SSE 日志流

```
GET /api/events                (Accept: text/event-stream)
  → 握手：200 + Content-Type + Cache-Control: no-cache + X-Accel-Buffering: no
  → 立即补发缓冲区内最近 N 条历史（避免刷新页面丢日志）
  → 订阅 LogBus，新事件以 `event: log\ndata: {json}\n\n` 推送
  → 每 15s 发送 `:heartbeat\n\n` 注释行防中间设备断连
  → req.on('close') → 清理订阅与定时器
```

### 4.4 总控台退出清理

```
process.on('SIGINT' | 'SIGTERM' | 'SIGBREAK')  → shutdown()
POST /api/shutdown                              → shutdown()   // 同一套流程，供脚本化调用
process.on('exit')                → killAllSync()   // 同步兜底，防止孤儿残留
shutdown():
  1. 停止接受新连接
  2. 取消所有待执行的自动巡检定时器
  3. 并发 stop() 所有受管服务（含 taskkill 树形杀）
  4. 关闭 SSE 连接 + closeAllConnections()
  5. 关闭 HTTP server
  6. 留 150ms 收尾窗口 → process.exit(0)
```

`process.on('exit')` 里只能做**同步**操作，因此该路径直接调用
`spawnSync('taskkill', ['/pid', pid, '/T', '/F'])`。

> **为什么必须取消自动巡检定时器**：启动后会延迟 1.2s 做一次自动巡检（刷新端口占用与健康灯）。
> 若在这 1.2s 内退出，巡检中的异步网络探测会与 libuv 关闭句柄竞态，
> Windows 上表现为 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`。
> 取消定时器 + 退出前留收尾窗口可彻底消除该竞态。

---

## 5. 安全设计

### 5.1 网络边界

- HTTP 服务 **只绑定 `127.0.0.1`**（`server.listen(port, '127.0.0.1')`），
  绝不使用 `0.0.0.0`；启动日志显式打印绑定地址。
- 浏览器打开动作同样只拼接 `127.0.0.1` + 端口。

### 5.2 命令注入防线

| 防线 | 做法 |
| --- | --- |
| **参数数组化** | `spawn(command, argsArray, { shell: false })`，参数不经 shell 解析 |
| **命令白名单** | 仅允许 `node / npm / npx / python / python3 / py / bun / deno`；绝对路径形式的命令按 basename 匹配白名单 |
| **元字符拦截** | 每个参数正则校验，禁止 `; & \| $ \` > < \n \r` 及 `()` `{}` |
| **工作区白名单** | `cwd` 必须是相对路径，`path.resolve` 后必须落在 `workspaceRoot` 之内（realpath 防符号链接逃逸） |
| **配置源可信** | 服务定义只从内存 store 读写，页面提交必须过 `validateServiceDefinition()` |

### 5.3 API 边界

| 场景 | 响应 |
| --- | --- |
| 未知服务 id | `404 { error: "service_not_found" }` |
| 定义非法（缺字段/类型错/越权路径） | `400 { error: "invalid_definition", details: [...] }` |
| 服务已在运行 | `409 { error: "already_running" }` |
| 端口被占用 | `409 { error: "port_in_use", port }` |
| 端口被系统保留 | `409 { error: "port_restricted" }` |
| 工作目录不存在 | `400 { error: "cwd_missing" }` |
| 入口脚本不存在 | `400 { error: "entry_missing" }` |
| 未知路由 | `404 { error: "not_found" }` |
| 已知路径的错误方法 | `405 { error: "method_not_allowed" }` |
| 非 JSON 请求体 / 超长请求体 | `400 / 413` |

请求体大小上限 64 KB（超限时读完剩余数据再回 413，避免客户端收到连接重置）；
所有错误统一 JSON 结构，前端统一 toast 展示。

---

## 6. 端口探测与健康检查

### 6.1 端口状态判定

拆成两个函数，职责分离 —— 因为 **bind 探测有副作用**：

```
probePort(port)            —— 无副作用，仅 connect
  connect 成功              → occupied（有监听者）
  ECONNREFUSED              → free
  EACCES                    → restricted（少数系统）
  其他 / 超时                → unknown

probePortBindable(port)    —— 仅 bind，用于识别系统保留段
  bind 成功                 → free（可绑定）
  EACCES                    → restricted（Windows 系统保留段，如 5175–5180）
  EADDRINUSE                → occupied
```

> **为什么不能合并**：bind 成功后再 close，端口会短暂进入 TIME_WAIT，
> 紧接着启动的服务进程 `listen` 同一端口可能收到 `EADDRINUSE`，
> 造成"探测行为干扰被测服务"。因此轮询与巡检路径只使用 `probePort`，
> `probePortBindable` 仅在**启动前**（子进程尚未 spawn）与**用户主动检查**时调用。
>
> 本机已知保留段：`5175 / 5177 / 5178 / 5179 / 5180`（EACCES 而非 EADDRINUSE）。
> 总控台自身默认端口选 `8790`，避开该区间。

### 6.2 健康检查

- `GET http://127.0.0.1:<port><healthPath>`，超时 `2000ms`。
- `2xx` 或 `3xx` → 绿灯；其余 → 红灯；连接失败/超时 → 红灯（附原因）。
- 记录 `latencyMs` 供前端展示。

---

## 7. 前端设计

### 7.1 布局

```
┌───────────────────────────────────────────────────────────┐
│ Header: Logo/标题 | 工作区路径 | 全部启动/停止/巡检 | 主题 │
├──────────────────────────┬────────────────────────────────┤
│ 服务卡片网格 (2 列)        │ 日志面板                       │
│ ┌──────────────────────┐ │ ┌──────────────────────────┐ │
│ │ ● 作品展厅   :8123 🟢 │ │ │ 过滤服务 ▾  关键词 [___]  │ │
│ │ 描述…                 │ │ │ 自动滚动 ☑        清空    │ │
│ │ [启动][停止][重启][↗] │ │ ├──────────────────────────┤ │
│ └──────────────────────┘ │ │ 20:41:03 stdout …          │ │
│                          │ │ 20:41:04 stderr …(红底)    │ │
│ [+ 新增服务]              │ └──────────────────────────┘ │
└──────────────────────────┴────────────────────────────────┘
```

- 桌面端（≥ 1080px）：左右分栏，日志面板占 42%。
- 窄屏（< 1080px）：上下堆叠，卡片单列。
- 断点：`1080px` / `720px`。

### 7.2 主题

CSS 变量双主题，`data-theme="dark|light"` 挂在 `<html>`，选择持久化到 `localStorage`：

| 令牌 | 暗色 | 亮色 |
| --- | --- | --- |
| `--bg` | `#0b0e14` | `#f5f7fa` |
| `--panel` | `#141924` | `#ffffff` |
| `--text` | `#e6edf3` | `#1f2937` |
| `--muted` | `#8b98ab` | `#64748b` |
| `--accent` | `#4c8dff` | `#2563eb` |
| `--ok` | `#2ecc71` | `#16a34a` |
| `--err` | `#ff5c5c` | `#dc2626` |

### 7.3 日志面板交互

- **过滤**：服务下拉（全部/单个）+ 关键词（大小写不敏感子串匹配）。
- **自动滚动**：开启时新日志自动滚到底；用户手动上滚时自动暂停并提示"已暂停自动滚动"。
- **报错高亮**：`stderr` / `level=error` 行使用红色左边条 + 淡红底色。
- **清空**：只清前端视图，不影响内存缓冲（避免新连上的客户端丢上下文）。
- **容量**：前端保留最近 1500 条，DOM 复用。

---

## 8. 测试策略（全 Mock，不污染真实目录）

| 文件 | 覆盖点 |
| --- | --- |
| `test/security.test.js` | schema 校验、命令白名单、元字符拦截、工作区越权路径 |
| `test/port.test.js` | free / occupied / restricted 判定、超时处理 |
| `test/log-bus.test.js` | 环形缓冲容量、按服务过滤、订阅/退订 |
| `test/service-manager.test.js` | spawn 成功/失败、状态机、优雅停止、孤儿回收、并发停止 |
| `test/sse.test.js` | 握手头、历史补发、实时推送、心跳、断开清理 |
| `test/api.test.js` | 全部 REST 路由 + 边界（404/400/409/413）+ XSS/注入载荷拒绝 |

**约定**（沿用本机既有经验）：

- npm script 使用 `node --test --test-force-exit "test/**/*.test.js"`（本机 Node 不接受目录参数）。
- 辅助模块放 `test/helpers/`，**不放** `test/` 根目录，避免被 `node --test` 当测试文件执行而挂起。
- 所有子进程用 `node -e "..."` 这类一次性脚本；端口用临时分配端口；工作目录用 `os.tmpdir()` 下的临时沙箱。
- 断言不依赖真实工作区文件、不启动真实展厅/下载器。

---

## 9. 目录结构

```
dev-launchpad/
├── 启动总控台.bat        # 双击入口（纯 ASCII，避免 cmd 代码页问题）
├── DESIGN.md
├── README.md
├── package.json
├── services.json         # 持久化的服务定义（页面增删会写回）
├── src/
│   ├── server.js  config.js  security.js  port.js
│   ├── log-bus.js  service-manager.js  api.js  sse.js
├── public/
│   ├── index.html  styles.css  app.js
├── test/
│   ├── helpers/fixtures.js   # 辅助模块（不在 test/ 根目录）
│   ├── fixtures/*.mjs        # 演示用沙盒脚本
│   └── *.test.js
└── scripts/
    ├── screenshot.mjs    # 无头 Chrome CDP 截图（双分辨率 × 双主题）
    ├── e2e-verify.mjs    # 全流程端到端验收
    └── build-bat.mjs     # 生成 bat（CRLF + 纯 ASCII）
```

> **批处理文件的编码约束**：cmd.exe 按**当前活动代码页**逐行解析 .bat。
> 无 BOM 的 UTF-8 脚本会让中文变乱码（甚至使 `rem` 注释行被当成命令执行）；
> 带 UTF-8 BOM 的脚本则因 BOM 粘在首行命令名上而使 `@echo off` 失效。
> 因此 `启动总控台.bat` **保持纯 ASCII**，中文提示由 node 侧输出
> （bat 内已执行 `chcp 65001`，node 的 UTF-8 输出显示正常）。

---

## 10. 验收标准

1. `启动总控台.bat` 双击可拉起总控台并自动打开浏览器。
2. 三个内置服务（展厅 8123 / model-arena 8088 / 下载器 8765）可一键启停，
   端口状态与健康灯正确反映真实情况。
3. 页面可新增自定义服务并立即启停，非法定义被拒并有明确提示。
4. 日志实时逐行输出，过滤/清空/自动滚动/报错高亮全部生效。
5. 关闭总控台后 `netstat` 中不再出现受管端口的监听进程。
6. `npm test` 全绿；无头截图双分辨率 × 双主题 ≥ 3 轮视觉修复闭环。
