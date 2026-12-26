# gemini-mac-host-repl-bridge

[English](README.md) | 简体中文

基于 Node.js 22+（TypeScript / ESM）的本地回环 HTTP-to-stdio MCP 桥接器，为 Gemini for Mac 等 AI 助手提供非沙盒的宿主机 Shell 执行环境、持久化 Node.js REPL、上游 MCP 工具组合以及多设备集群编排能力。

![Host REPL Bridge 多节点控制面板](docs/public/images/hub-dashboard-zh.png)

在 Gemini 中提及 `@Host Repl Bridge`，即可直接在你的 Mac、Windows 电脑、Linux 服务器和已 Root 的 Android 手机上执行 Shell 命令、运行持久化 Node.js REPL、读取本地截图并调用上游 MCP 服务；所有在线节点与最近执行的命令都会实时显示在控制面板中。

> **使用提示**：在对话中提及 `@Host Repl Bridge` 即可调用宿主机工具；如果长对话触发上下文压缩导致模型不再主动调用，在下一条消息里重新 `@Host Repl Bridge` 一次即可恢复。

## 快速开始

**macOS：**

```bash
git clone https://github.com/SlopCommunistCooperative/gemini-app-host-repl-bridge.git
cd gemini-app-host-repl-bridge
bash scripts/install.sh
```

**Windows（PowerShell）：**

```powershell
git clone https://github.com/SlopCommunistCooperative/gemini-app-host-repl-bridge.git
cd gemini-app-host-repl-bridge
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

完整使用文档见项目文档站（`docs/`，支持中英文双语）。

## 本地开发

```bash
npm install
npm run build
npm test          # Vitest 单元测试与端到端 HTTP/桥接测试
npm run typecheck # TypeScript 严格类型检查
npm run lint      # Biome 代码检查与格式校验
```

## 项目结构

- `src/cli/server.ts`：宿主机守护进程（Hono + MCP SDK Streamable HTTP，或 `--stdio` 模式）
- `src/cli/bridge.ts`：沙盒侧 stdio-to-loopback-HTTP 桥接器
- `src/mcp/server.ts`：基于 `@modelcontextprotocol/sdk` 与 `zod` 的 MCP 工具注册
- `src/mcp/upstream/`：上游 MCP 服务配置、工具目录缓存、OAuth 2.1 客户端与懒连接管理器
- `src/runtime/shell.ts`：有状态 Shell 会话与后台任务管理器
- `src/runtime/js-repl.ts`：带串行化 `cwd` 隔离的持久化 `vm.Context` JS REPL
- `src/runtime/shell-env.ts`：启动时交互式登录 Shell 环境变量继承
- `src/cli/agent.ts`：反向隧道 Agent（WebSocket `/agent/ws`，支持自动回退 SSE `/agent/stream`）
- `src/hub/`：多节点 Hub 注册表、HTTP/SSH 节点适配器与周期性健康探测
- `src/auth/oauth-server.ts`：内置入站 OAuth 2.1 服务端（RFC 9728 / 8414 / 7591 / PKCE S256）
- `src/ui/`：中英文网页（控制面板、登录、OAuth 授权），与 Worker 共用。详见 [`DESIGN.md`](DESIGN.md)
- `src/infra/`：Zod 校验的配置加载、Bearer Token 鉴权（`timingSafeEqual`）与 JSONL 审计日志
- `worker/`：基于 Cloudflare Workers + Durable Objects 的 Serverless Hub
- `agent-go/` 与 `android/`：零依赖 Go 反向隧道 Agent、Magisk/KernelSU/APatch 模块及 Shizuku APK
- `docs/`：基于 Fumadocs 构建的中英双语用户文档站

## 核心工具

- `shell_exec`：在宿主机执行 Shell 命令，支持 `cwd`、`env`、`timeout_ms` 与有状态 `session_id`。
- `shell_session_reset`：重置 Shell 会话（`*` 清空全部）。
- `shell_bg_start` / `shell_bg_status` / `shell_bg_input` / `shell_bg_kill`：管理后台 Shell 进程，支持可选 `node-pty` 伪终端（`pty: true`）、多轮交互输入（`shell_bg_input`）以及 `notify_on_exit` 退出邮件唤醒回调（`[REPL-DONE:<job_id>]`），同时覆盖本机与远端节点。
- `js_eval`：持久化 Node.js `vm.Context` REPL，支持 `require`、动态 `import()`、`fetch`、控制台输出捕获与顶层 `await`（最近结果保存在 `$_`）。
- `js_reset`：重置 JS REPL 会话（`*` 清空全部）。
- `read_image`：从任意节点（Node.js、Go/Android Agent、SSH）读取图片并以原生 MCP 图片块返回。
- `host_status`：查看运行状态、活跃会话、后台任务与 `wake_mailer` 唤醒发件状态。

## 在 `js_eval` 中使用上游 MCP 工具

在 `~/.local/share/host-repl-mcp/mcp-servers.json` 中配置上游 MCP 服务（可通过 `HOST_REPL_MCP_CONFIG` 覆盖）：

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}" },
      "idleTimeoutMs": 300000
    },
    "linear": {
      "url": "https://mcp.linear.app/mcp",
      "auth": "oauth"
    }
  }
}
```

在 `js_eval` 内通过全局 `mcp` 对象调用（懒连接、`cache/tools.json` 磁盘缓存、断线自动重连）：

- `await mcp.search(query?)`：搜索缓存/已发现的上游工具。
- `await mcp.describe(server, tool?)`：查看服务或工具的精简 TypeScript 签名。
- `await mcp.<server>.<tool>(args)` / `await mcp.call(server, rawTool, args)`：调用上游工具，自动解包 JSON/`structuredContent`（`isError: true` 时抛出异常）。
- `mcp.status()` / `await mcp.reload()` / `await mcp.auth(server)`：查看状态、热重载配置或触发浏览器 OAuth 2.1 登录（回调地址 `http://127.0.0.1:18766/oauth/callback`）。

## 运维说明

- 默认端口：`18766`（通过 `HOST_REPL_PORT` 覆盖）
- 状态目录：`~/.local/share/host-repl-mcp`（通过 `HOST_REPL_DIR` 覆盖）
- 交互式 Shell 环境变量继承：默认开启（启动时捕获一次交互式登录 Shell 如 `~/.zshrc` 导出的环境变量与 `PATH`，供 `shell_exec` 与 `js_eval` 使用；设置 `HOST_REPL_INHERIT_SHELL_ENV=0` 关闭，通过 `HOST_REPL_SHELL_ENV_TIMEOUT_MS` 调整超时）
- 审计日志：`~/.local/share/host-repl-mcp/audit.jsonl`（设置 `HOST_REPL_AUDIT=0` 关闭）
- 后台任务退出邮件唤醒（可选）：在 Hub 配置 `HOST_REPL_SMTP_USER`、`HOST_REPL_SMTP_PASS`、`HOST_REPL_WAKE_TO`（可选 `HOST_REPL_SMTP_HOST`、`HOST_REPL_SMTP_PORT`、`HOST_REPL_WAKE_FROM_NAME`）即可开启 `shell_bg_start(..., notify_on_exit: true)` 回调
- 直接 stdio 模式：`npm run stdio`（或 `node dist/cli/server.js --stdio`）
- 卸载：`bash scripts/uninstall.sh`（macOS）或 `powershell -ExecutionPolicy Bypass -File scripts\uninstall.ps1`（Windows）

## 远程 MCP（OAuth 2.1）与控制面板

启用内置 OAuth 2.1（RFC 9728 / RFC 8414 / RFC 7591 / PKCE S256）与控制面板（`/`、`/login`、`/api/fleet`）：

```bash
HOST_REPL_OAUTH_ENABLED=1 \
HOST_REPL_OAUTH_PASSWORD="your-strong-password" \
HOST_REPL_PUBLIC_URL="https://your-tunnel-domain.example.com" \
node dist/cli/server.js
```

> **安全提示**：切勿在未配置 HTTPS 与强 `HOST_REPL_OAUTH_PASSWORD` 的情况下暴露本服务。批准 OAuth 客户端即授予非沙盒宿主机 Shell 与 Node.js REPL 访问权限。

## 多节点 Hub 模式

使用一台带 OAuth 2.1 的中心 Hub，将多台设备（macOS、Windows、Linux 服务器、Android 手机）接入同一个 MCP 连接器：

1. 创建 `nodes.json`（参考 `nodes.example.json`），定义 `local_node` 与类型为 `agent`、`http` 或 `ssh` 的远程 `nodes`。
2. 使用 `HOST_REPL_NODES_CONFIG=/path/to/nodes.json` 启动 Hub（支持 `SIGHUP` 热重载、周期性 SSH/HTTP 健康探测，以及基于 `HOST_REPL_ENROLL_TOKEN` 的零断联动态主机自动注册与控制面板/API 审批、轮换、删除）。
   控制面板根据每个节点的 `tags` 绘制对应外观：`laptop`、`desktop`、`phone` 或 `server`。未设置时按平台判断。
3. 通过 `node dist/cli/agent.js --connect https://your-hub.example.com` 连接反向隧道 Agent（默认支持 WebSocket `/agent/ws` 并自动回退到 SSE `/agent/stream`；可通过 `--transport ws|sse|auto` 覆盖）。

### Docker 部署（Hub + WebUI）

GitHub Container Registry 提供预构建的多架构（`linux/amd64`、`linux/arm64`）镜像，用于快速部署中心 Hub。镜像默认通过 `HOST_REPL_NODES_CONFIG` 读取 `/data/nodes.json`。

你在 `nodes.json` 中设置 `"local_node": false`，即可运行纯 Hub 与 WebUI，不将容器自身暴露为本地执行节点：

```json
{
  "local_node": false,
  "nodes": []
}
```

你执行 `docker run` 启动容器：

```bash
docker run -d --name host-repl-hub \
  -p 18766:18766 \
  -v host-repl-hub-data:/data \
  -v /path/to/nodes.json:/data/nodes.json:ro \
  -e HOST_REPL_PUBLIC_URL=https://your-hub.example.com \
  -e HOST_REPL_OAUTH_ENABLED=1 \
  -e HOST_REPL_OAUTH_PASSWORD=replace-with-strong-password \
  -e HOST_REPL_ENROLL_TOKEN=replace-with-enroll-token \
  ghcr.io/slopcommunistcooperative/gemini-app-host-repl-bridge:latest
```

当 `/data/token` 不存在时，入口脚本自动生成随机 Bearer Token、写入 `/data/token` 并输出到 `stderr`。

## Serverless Hub（Cloudflare Workers）与 Android Go Agent

- **Cloudflare Workers + Durable Objects Hub**：支持零断联主机自动注册（`ENROLL_TOKEN` + `--enroll` / `HOST_REPL_ENROLL_TOKEN`，基于 DO SQLite 持久化无需 KV，支持可选人工审批与控制面板/API 管理）。参见 [`worker/README.md`](worker/README.md)。
- **Android Go Agent（Magisk/KernelSU/APatch 或 Shizuku）**：参见 [`android/README.md`](android/README.md)。
