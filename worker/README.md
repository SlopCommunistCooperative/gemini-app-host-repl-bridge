# Cloudflare Workers + Durable Objects Hub

Serverless multi-node Hub for `gemini-app-host-repl-bridge`, running on **Cloudflare Workers + SQLite-backed Durable Objects** (compatible with the **Workers Free** plan).

## Architecture

- **Zero VPS required**: `HubDurableObject` handles OAuth 2.1 (RFC 9728 / 8414 / 7591 / PKCE S256), MCP Streamable HTTP (`/mcp`), dashboard (`/`), and reverse-tunnel agent routing (`/agent/ws`).
- **WebSocket Hibernation**: Agents connect over `/agent/ws` and send `"ping"` every 30s. The Durable Object uses `setWebSocketAutoResponse("ping", "pong")`, so Cloudflare's edge answers keepalives **without waking the DO**, keeping idle Duration usage near zero.
- **SQLite Persistence (No KV required)**: OAuth clients, tokens, dynamically enrolled hosts (`registered_nodes`, storing only SHA-256 token hashes), persisted default host (`hub_meta`), node metadata cache, UI sessions, and recent audit logs live inside the Durable Object's embedded SQLite database (`ctx.storage.sql`). Keeping everything in DO SQLite avoids Cloudflare KV write limits and eventual-consistency lag without adding a separate storage service; Workers, Durable Object compute, and SQLite still have independent quotas.
- **Stateless Worker Preflight**: Before calling `env.HUB_DO.idFromName("main")`, the Worker entry runs `checkWorkerPreflight()` to handle `OPTIONS` CORS preflight (`204`), reject disabled/unauthorized/oversized `POST /agent/register` calls (`403`/`401`/`413`), and reject invalid `GET /agent/ws` requests (`426`/`401`). The Worker also answers `GET /health` without touching the DO and rejects disabled or declared-oversize dynamic OAuth registrations. Other requests may still reach the DO. Use authenticated `GET /api/fleet` for backend diagnostics; the public health response is liveness only.
- **Zero-disconnect dynamic enrollment**: Adding, approving, rotating, or removing one dynamic host never updates Worker secrets or restarts the Durable Object, so unaffected active agent WebSockets stay connected.
- **Supported node types**:
  - `agent` (WebSocket reverse-tunnel via `node dist/cli/agent.js --connect https://<your-worker>`)
  - `http` (Direct Streamable HTTP upstream)
  - Note: `local_node` and `ssh` are not supported on Cloudflare Workers and are skipped automatically.

## Deploy

```bash
cd worker
npx wrangler login
npx wrangler deploy
```

### Configure Secrets

1. **OAuth & Dashboard password** (required when `OAUTH_ENABLED=1`):
   ```bash
   npx wrangler secret put OAUTH_PASSWORD
   ```

2. **Dynamic host auto-enrollment** *(recommended for multi-host setups)*:
   ```bash
   npx wrangler secret put ENROLL_TOKEN
   ```
   Optional `wrangler.jsonc` vars:
   - `ENROLL_AUTO_APPROVE`: `"1"` (default) activates new hosts immediately; set `"0"` to register new hosts as `pending` until approved in the Dashboard or via API.
   - `MAX_DYNAMIC_NODES`: maximum dynamically enrolled hosts (default `"50"`, clamped to `1..500`).

3. **Static nodes configuration** *(optional; static entries always take precedence over dynamic rows with the same ID)* — choose either:
   - **Multi-node JSON (`NODES_CONFIG`)**:
     ```bash
     npx wrangler secret put NODES_CONFIG
     ```
     Paste a JSON matching `nodes.example.json` (only `agent` and `http` entries):
     ```json
     {
       "default_node": "mac",
       "nodes": [
         {
           "id": "mac",
           "type": "agent",
           "token": "replace-with-strong-random-token",
           "description": "MacBook Air",
           "tags": ["macos", "laptop"]
         }
       ]
     }
     ```
   - **Single-node shortcut (`NODE_ID` + `NODE_TOKEN`)**:
     ```bash
     npx wrangler secret put NODE_ID
     npx wrangler secret put NODE_TOKEN
     ```

4. *(Optional)* **Static Bearer token** for direct `/mcp` clients and `/api/nodes` admin requests without OAuth:
   ```bash
   npx wrangler secret put HOST_REPL_TOKEN
   ```

## Connect an Agent Node

### Option A: One-command auto-enrollment (recommended)

Requires `ENROLL_TOKEN` set on the Worker. On first start, the agent calls `POST /agent/register`, receives a unique per-host `nt_...` token (stored only as a SHA-256 hash on the Hub), saves it to `~/.local/share/host-repl-mcp/agent-credentials.json` (`0600`), and connects over `/agent/ws` without touching any other connected agent:

```bash
HOST_REPL_ENROLL_TOKEN="your-enroll-token" \
node dist/cli/agent.js --connect https://host-repl-hub.<your-subdomain>.workers.dev
```

Pass `--enroll <token>`, `--node-id <name>`, `--description "<text>"`, `--tags "linux,gpu"`, or `--credentials <path>` if you want to customize enrollment options instead of deriving the ID from the hostname. Subsequent restarts reuse the saved credential automatically. If `ENROLL_AUTO_APPROVE=0`, the host connects once approved (returning HTTP `403` while pending, with `5s`–`30s` backoff and no duplicate registration).

### Option B: Pre-configured static node token

On your Mac / Windows / Linux machine:

```bash
HOST_REPL_NODE_ID=mac \
HOST_REPL_NODE_TOKEN="replace-with-strong-random-token" \
node dist/cli/agent.js --connect https://host-repl-hub.<your-subdomain>.workers.dev
```

`src/cli/agent.ts` defaults to `--transport auto`: it connects via WebSocket (`/agent/ws`) to a Cloudflare Worker Hub and automatically falls back to SSE (`/agent/stream`) for traditional Node.js Hubs. You can also force WebSocket explicitly with `--transport ws` (or `HOST_REPL_AGENT_TRANSPORT=ws`).

## Admin Node Management API

All `/api/nodes*` endpoints accept either a Dashboard session cookie (with same-origin `Origin` check on mutating requests) or a Bearer token (`HOST_REPL_TOKEN` or OAuth access token), and return `Cache-Control: no-store`:

- `GET /api/nodes` — list all static and dynamic nodes (including `pending`), counts, `max_dynamic_nodes`, `dynamic_count`, and `features`.
- `POST /api/nodes/:id/approve` — approve a `pending` dynamic node (idempotent if already `active`; `400` on static nodes).
- `POST /api/nodes/:id/rotate-token` — issue a new one-time `node_token` for a dynamic node and immediately close its active WebSockets with close code `4003`.
- `POST /api/nodes/:id/default` — persist `default_node` in DO SQLite (works for any `active` static or dynamic node; `409` if `pending`).
- `DELETE /api/nodes/:id` — delete a dynamic node and its cached info, close its active WebSockets with close code `4003`, and clear persisted `default_node` if it pointed to that node (`400` on static nodes).

## OAuth client registration and quotas

- Dynamic client registration remains enabled by default for automatic MCP onboarding. Set `OAUTH_DYNAMIC_REGISTRATION="0"` to disable it when all clients are preconfigured (for example, with `OAUTH_CLIENT_ID` and `OAUTH_REDIRECT_URIS`). The discovery document then omits `registration_endpoint`. Existing client IDs and tokens are not removed.
- `OAUTH_MAX_CLIENTS` caps the total registry (including any configured static entry) for new dynamic registrations. Default: 100; maximum: 1000. A full registry returns HTTP 429 without inserting an OAuth client or audit row. This does not evict existing clients or limit request volume. For publicly reachable dynamic registration, use an edge rate limit as a separate control.
- Each registration body is limited to 16 KiB, including bodies without `Content-Length`; each registration supports at most eight redirect URIs of up to 2048 characters each.

## Connect Gemini as Remote MCP

In Gemini Custom Connectors:
- **URL**: `https://host-repl-hub.<your-subdomain>.workers.dev/mcp`
- **Auth**: OAuth 2.1 (discovered automatically via `/.well-known/oauth-protected-resource`), approve with your `OAUTH_PASSWORD`.
