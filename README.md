# Dev Launchpad · 本地项目总控启动台

> 零重型依赖（仅 Node.js 标准库）的本地"总控台"：把工作区里散落的多个本地服务
> 统一纳管，一键启停、端口与健康巡检、SSE 实时日志，退出时**不留孤儿进程**。

![Dev Launchpad](.shots/final/desktop-dark.png)

---

## 快速开始

双击 **`启动总控台.bat`**（或命令行）：

```bat
启动总控台.bat
```

浏览器会自动打开 `http://127.0.0.1:8790/`。

```bash
# 等价命令
npm start                  # 默认端口 8790，自动打开浏览器
npm run start:no-open      # 不自动打开浏览器
node src/server.js --port 8080
```

**环境要求**：Node.js ≥ 18.17（实测 v24.15.0）。无需 `npm install` —— 本项目零运行时依赖。

---

## 功能

### 1. 服务一键启停与健康巡检

- **默认纳管**工作区里的两个真实服务：

  | 服务 | 命令 | 端口 | 目录 |
  | --- | --- | --- | --- |
  | 作品展厅 | `node server.mjs` | 8123 | `showcase/tools/` |
  | 视频下载器 | `python server.py --port 8765 --no-browser` | 8765 | `video-downloader/` |

- 每个卡片提供 **启动 / 停止 / 重启 / 打开浏览器**；顶栏提供 **全部启动 / 全部停止 / 全量巡检**。
- **端口状态**实时显示：`空闲` / `已占用` / `系统保留`（Windows 保留段如 5175–5180 会被识别并拒绝启动）。
- **健康灯**：HTTP 探活，绿/红灯 + 响应延迟；服务崩溃时卡片直接显示子进程 stderr 的失败原因。
- **自定义纳管**：点「新增服务」在页面上增删改服务定义，无需改代码；定义持久化在 `services.json`。

### 2. 实时日志流（SSE）

- 每个子进程的 stdout / stderr **逐行**推送到右侧日志面板。
- 支持 **按服务过滤**、**关键词过滤**、**清空**、**自动滚动**；stderr 行红色高亮。
- 新连接自动补发历史日志，刷新页面不丢上下文；同一批日志在「初始拉取」与「SSE 补发」之间按服务端唯一序号去重，不会重复。

### 3. 安全与测试

- HTTP 服务**只绑定 `127.0.0.1`**。
- 命令**参数数组化**（`shell: false`），参数不经 shell 解析；命令走白名单（`node / nodejs / python / python3 / py / bun / deno`）。
- 拦截 shell 元字符（`; & | $ \` > <` 等）、拒绝工作区外的工作目录、拒绝 `//host` 形式的路径。
- **92 项自动化测试**全部通过，覆盖子进程生命周期、端口探测、SSE 日志与 API 边界；全部使用系统临时目录中的沙盒，**不触碰真实工作区**。

### 4. 退出不留孤儿

- `Ctrl+C` 关闭总控台 → 优雅停止全部受管服务 → 关闭 SSE → 退出。
- Windows 下用 `taskkill /T /F` **终结整棵进程树**，连 `python server.py` 派生的 `yt-dlp`/`ffmpeg` 孙进程一并回收。
- 进程退出钩子里还有一层**同步强杀兜底**，即使总控台被强杀也不会留下监听端口的孤儿。

---

## 目录结构

```
dev-launchpad/
├── 启动总控台.bat        # 双击入口
├── DESIGN.md             # 架构设计文档
├── README.md
├── package.json
├── services.json         # 服务定义（页面增删改会写回此文件）
├── src/
│   ├── server.js         # 入口：装配、监听 127.0.0.1、信号处理、优雅退出
│   ├── config.js         # 工作区解析、默认服务定义、持久化
│   ├── security.js       # 输入校验与沙箱边界
│   ├── port.js           # 端口探测（无副作用 connect / bind 双阶段）、健康探活
│   ├── log-bus.js        # 日志环形缓冲 + 广播
│   ├── service-manager.js# 子进程生命周期：spawn / 停止 / 崩溃归因 / 回收
│   ├── api.js            # REST 路由与边界
│   └── sse.js            # SSE 通道：握手、补发、心跳、断线清理
├── public/               # 前端（原生 JS，无框架）
├── test/
│   ├── helpers/          # 夹具（不放 test/ 根目录，避免被 node --test 当测试执行）
│   ├── fixtures/         # 演示用沙盒脚本
│   └── *.test.js
└── scripts/
    ├── screenshot.mjs    # 无头 Chrome 截图（双分辨率 × 双主题）+ 视觉巡检
    ├── e2e-verify.mjs    # 全流程端到端验收
    └── build-bat.mjs     # 生成 CRLF 行尾的 .bat
```

---

## 常用命令

```bash
npm test          # 92 项测试（node --test --test-force-exit --test-timeout=60000）
npm start         # 启动总控台
npm run shot -- r1   # 无头浏览器截图 + 视觉巡检报告（输出到 .shots/r1/）
node scripts/e2e-verify.mjs   # 全流程端到端验收（接管真实服务 → 巡检 → 退出回收）
```

---

## REST 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 工作区根路径 + 全部服务状态 |
| GET | `/api/services` | 服务列表 |
| POST | `/api/services` | 新增服务（定义需通过校验） |
| PUT | `/api/services/:id` | 更新服务定义 |
| DELETE | `/api/services/:id` | 删除服务（先停止） |
| POST | `/api/services/:id/start` | 启动（可带 `{"force":true}` 忽略端口占用） |
| POST | `/api/services/:id/stop` | 停止 |
| POST | `/api/services/:id/restart` | 重启 |
| GET | `/api/services/:id/inspect` | 端口状态 + 健康检查 |
| POST | `/api/inspect-all` | 全量巡检 |
| POST | `/api/services/:id/open` | 用默认浏览器打开 |
| GET | `/api/logs?serviceId=&limit=` | 历史日志 |
| GET | `/api/events` | SSE 实时日志流 |
| POST | `/api/shutdown` | 优雅退出总控台（回收全部受管进程） |

错误统一返回 JSON：`{ "error": "<code>", "message": "<可读说明>", "details": [...] }`。

---

## 注意事项

- **命令白名单不含 `npm` / `npx`**：Windows 上它们是 `.cmd` 脚本，无法以 `shell:false` 启动
  （实测 `spawn npm.cmd` → `EINVAL`），而用 shell 启动又会引入注入面。
  需要跑 npm script 时请改用 `node <脚本路径>`。
- **默认端口 8790**，避开本机 Windows 保留段 `5175 / 5177–5180`。
  端口被占用时总控台会自动尝试 `8791 → 8793`。
- **`启动总控台.bat` 是纯 ASCII 文件**：cmd.exe 按当前活动代码页逐行解析批处理，
  无 BOM 的 UTF-8 会让中文乱码、带 BOM 又会破坏首行命令。
  因此 bat 内只用英文提示，中文横幅由 node 输出（bat 已执行 `chcp 65001`）。
- **`model-arena` 的健康检查路径是 `/`**：它是 Express 单页应用，
  未知路径回退 `index.html`，没有 `/api/health` 这类探活路由。
- 服务定义的 `args` 里的脚本路径**相对于 `cwd`** 解析。
  总控台会在启动前预检入口文件是否存在，避免子进程以 `MODULE_NOT_FOUND` 崩溃。
- `services.json` 中 `cwd` 必须是**相对于工作区根**的路径；绝对路径与 `..` 会被拒绝。

---

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `PORT` | 总控台端口（默认 8790） |
| `DEV_LAUNCHPAD_WORKSPACE` | 工作区根目录（默认 dev-launchpad 的父目录） |
| `DEV_LAUNCHPAD_SERVICES_FILE` | 服务定义文件路径（测试隔离用） |

---

## 相关文档

架构设计、数据模型、关键流程与安全边界详见 [DESIGN.md](./DESIGN.md)。
