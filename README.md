# gemini-mac-host-repl-bridge

English | [简体中文](README.zh-CN.md)

Node.js 22+ (TypeScript / ESM) loopback HTTP-to-stdio MCP bridge providing host shell execution and a persistent Node.js REPL for Gemini for Mac.

![Host REPL Bridge Fleet Dashboard](docs/public/images/hub-dashboard-en.png)

Mention `@Host Repl Bridge` in Gemini to run shell commands, persistent Node.js REPL scripts, local image reads, and upstream MCP tools across your Mac, Windows desktop, Linux servers, and rooted Android phones, with online nodes and recent commands shown live in the Hub dashboard.

> **Tip**: Mention `@Host Repl Bridge` whenever you want Gemini to call host tools. If a long conversation compacts context and Gemini stops calling them, mention `@Host Repl Bridge` again in your next message to re-engage it.

## Quick Start

**macOS:**

```bash
git clone https://github.com/SlopCommunistCooperative/gemini-app-host-repl-bridge.git
cd gemini-app-host-repl-bridge
bash scripts/install.sh
```

**Windows (PowerShell):**

```powershell
git clone https://github.com/SlopCommunistCooperative/gemini-app-host-repl-bridge.git
cd gemini-app-host-repl-bridge
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

## Development

```bash
npm install
npm run build
npm test          # Vitest unit + end-to-end HTTP/bridge suite
npm run typecheck # TypeScript strict check
npm run lint      # Biome lint & format check
```

## Project Structure

- `src/cli/server.ts`: Host daemon (Hono + MCP SDK Streamable HTTP, or `--stdio` mode)
- `src/cli/bridge.ts`: Sandbox-side stdio-to-loopback-HTTP bridge
- `src/mcp/server.ts`: MCP tool registration powered by `@modelcontextprotocol/sdk` & `zod`
- `src/mcp/upstream/`: Upstream MCP config, tool catalog cache, OAuth 2.1 client, and lazy connection manager
- `src/runtime/shell.ts`: Stateful shell sessions and background job manager
- `src/runtime/js-repl.ts`: Persistent `vm.Context` JS REPL with serialized `cwd` isolation
- `src/runtime/shell-env.ts`: Startup interactive login shell environment inheritance
- `src/cli/agent.ts`: Reverse-tunnel agent (WebSocket `/agent/ws` with automatic SSE `/agent/stream` fallback)
- `src/hub/`: Multi-node Hub registry, HTTP/SSH node adapters, and periodic health probes
- `src/auth/oauth-server.ts`: Built-in inbound OAuth 2.1 server (RFC 9728 / 8414 / 7591 / PKCE S256)
- `src/ui/`: Web pages (dashboard, sign-in, OAuth consent) in English and Chinese, shared with the Worker. See [`DESIGN.md`](DESIGN.md)
- `src/infra/`: Zod-validated config, Bearer token auth (`timingSafeEqual`), JSONL audit logger
- `worker/`: Cloudflare Workers + Durable Objects serverless Hub
- `agent-go/` & `android/`: Zero-dependency Go reverse-tunnel agent, Magisk/KernelSU/APatch module, and Shizuku APK

## Tools

- `shell_exec`: Run shell commands on the host with optional `cwd`, `env`, `timeout_ms`, and `session_id` (persists `cwd` across calls).
- `shell_session_reset`: Reset a shell session (`*` clears all).
- `shell_bg_start` / `shell_bg_status` / `shell_bg_input` / `shell_bg_kill`: Manage background shell processes, allocate optional `node-pty` pseudo-terminals (`pty: true`), send multi-turn interactive input (`shell_bg_input`), and trigger `notify_on_exit` SMTP wake-up emails (`[REPL-DONE:<job_id>]`) across local and remote nodes.
- `js_eval`: Persistent Node.js `vm.Context` REPL supporting `require`, dynamic `import()`, `fetch`, console capture, and top-level `await` (last result in `$_`).
- `js_reset`: Reset a JS REPL session (`*` clears all).
- `read_image`: Read an image file from any node (Node.js, Go/Android agent, or SSH) and return it as a native MCP image block.
- `host_status`: Inspect runtime status, active sessions, background jobs, and `wake_mailer` configuration.

## Upstream MCP Tools in `js_eval`

Configure upstream MCP servers in `~/.local/share/host-repl-mcp/mcp-servers.json` (override with `HOST_REPL_MCP_CONFIG`):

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

Inside `js_eval`, use the global `mcp` object (lazy-connected, cached in `cache/tools.json`, auto-reconnecting on disconnect):

- `await mcp.search(query?)`: Search cached/discovered tools across upstream servers.
- `await mcp.describe(server, tool?)`: View compact TypeScript signatures for a server or tool.
- `await mcp.<server>.<tool>(args)` / `await mcp.call(server, rawTool, args)`: Call upstream tools with automatic JSON/`structuredContent` unwrapping (throws on `isError: true`).
- `mcp.status()` / `await mcp.reload()` / `await mcp.auth(server)`: Inspect status, reload config, or trigger browser OAuth 2.1 login (callback at `http://127.0.0.1:18766/oauth/callback`).

## Operations

- Default port: `18766` (override with `HOST_REPL_PORT`)
- State dir: `~/.local/share/host-repl-mcp` (override with `HOST_REPL_DIR`)
- Interactive shell env inheritance: enabled by default at server startup (captures exported env and `PATH` from your interactive login shell once, e.g. `~/.zshrc`, for both `shell_exec` and `js_eval`; disable with `HOST_REPL_INHERIT_SHELL_ENV=0`, tune timeout with `HOST_REPL_SHELL_ENV_TIMEOUT_MS`)
- Audit log: `~/.local/share/host-repl-mcp/audit.jsonl` (disable with `HOST_REPL_AUDIT=0`)
- Wake-on-exit SMTP (optional): set `HOST_REPL_SMTP_USER`, `HOST_REPL_SMTP_PASS`, and `HOST_REPL_WAKE_TO` (optional `HOST_REPL_SMTP_HOST`, `HOST_REPL_SMTP_PORT`, `HOST_REPL_WAKE_FROM_NAME`) on the Hub to enable `shell_bg_start(..., notify_on_exit: true)` callbacks
- Direct stdio mode: `npm run stdio` (or `node dist/cli/server.js --stdio`)
- Uninstall: `bash scripts/uninstall.sh` (macOS) or `powershell -ExecutionPolicy Bypass -File scripts\uninstall.ps1` (Windows)

## Remote MCP (OAuth 2.1) & Dashboard

Enable built-in OAuth 2.1 (RFC 9728 / RFC 8414 / RFC 7591 / PKCE S256) and the dashboard (`/`, `/login`, `/api/fleet`):

```bash
HOST_REPL_OAUTH_ENABLED=1 \
HOST_REPL_OAUTH_PASSWORD="your-strong-password" \
HOST_REPL_PUBLIC_URL="https://your-tunnel-domain.example.com" \
node dist/cli/server.js
```

> **Security note**: Never expose this server without HTTPS and a strong `HOST_REPL_OAUTH_PASSWORD`. Approving an OAuth client grants unsandboxed host shell and Node.js REPL access.

## Multi-Node Hub Mode

Run one central Hub with OAuth 2.1 and connect multiple machines (macOS, Windows, Linux servers, Android devices) behind a single MCP connector.

1. Create a `nodes.json` (see `nodes.example.json`) defining `local_node` and remote `nodes` of type `agent`, `http`, or `ssh`.
2. Start the Hub with `HOST_REPL_NODES_CONFIG=/path/to/nodes.json` (supports `SIGHUP` hot-reload, periodic SSH/HTTP health probes, and zero-disconnect dynamic host enrollment via `HOST_REPL_ENROLL_TOKEN` + Dashboard/API approval, token rotation, and removal).
   The dashboard draws each machine from its `tags`: `laptop`, `desktop`, `tablet`, `phone` or `server`. Without one it goes by the platform.
3. Connect reverse-tunnel agents via `node dist/cli/agent.js --connect https://your-hub.example.com` (supports WebSocket `/agent/ws` with automatic SSE `/agent/stream` fallback; override with `--transport ws|sse|auto`).

### Docker (Hub + WebUI)

GitHub Container Registry hosts prebuilt multi-arch (`linux/amd64`, `linux/arm64`) images for Hub deployment. The image reads `/data/nodes.json` through `HOST_REPL_NODES_CONFIG`.

You set `"local_node": false` in `nodes.json` to run a pure Hub and WebUI without local execution inside the container:

```json
{
  "local_node": false,
  "nodes": []
}
```

You start the container with `docker run`:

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

The entrypoint generates a random bearer token at `/data/token` and prints it to `stderr` when `/data/token` does not exist.

## Serverless Hub (Cloudflare Workers) & Android Go Agent

- **Cloudflare Workers + Durable Objects Hub**: Supports zero-disconnect host auto-enrollment (`ENROLL_TOKEN` + `--enroll` / `HOST_REPL_ENROLL_TOKEN`, DO SQLite persistence with no KV required, optional manual approval, and Dashboard/API management). See [`worker/README.md`](worker/README.md).
- **Android Go Agent (Magisk/KernelSU/APatch or Shizuku)**: See [`android/README.md`](android/README.md).
