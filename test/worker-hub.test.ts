import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AGENT_CLOSE_CODE_REVOKED,
  MAX_ENROLL_BODY_BYTES,
  MAX_OAUTH_REGISTER_BODY_BYTES,
} from "../src/hub/enroll-core.js";
// @ts-expect-error Worker ESM module has no TypeScript declarations
import { HubCore } from "../worker/src/hub-do.mjs";
// @ts-expect-error Worker ESM module has no TypeScript declarations
import worker from "../worker/src/index.mjs";
// @ts-expect-error Worker ESM module has no TypeScript declarations
import { sha256Base64Url, sha256Hex } from "../worker/src/utils.mjs";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

function createSqlAdapter() {
  const db = new DatabaseSync(":memory:");
  return {
    exec(sql: string, ...params: unknown[]) {
      if (params.length === 0 && sql.includes(";")) {
        const stmts = sql
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean);
        if (stmts.length > 1) {
          for (const stmt of stmts) db.exec(stmt);
          return { toArray: () => [] };
        }
      }
      const trimmed = sql.trim();
      const stmt = db.prepare(trimmed);
      if (/^SELECT/i.test(trimmed)) {
        const rows = stmt.all(...(params as never[]));
        return { toArray: () => rows };
      }
      stmt.run(...(params as never[]));
      return { toArray: () => [] };
    },
  };
}

class MockSocket {
  peer: MockSocket | null = null;
  attachment: unknown = null;
  closed = false;
  messages: string[] = [];
  onMessage: ((data: string) => void) | null = null;
  onClose: ((code: number, reason: string) => void) | null = null;

  send(data: string) {
    if (this.closed) throw new Error("Socket closed");
    if (this.peer) {
      this.peer.messages.push(data);
      if (this.peer.onMessage) this.peer.onMessage(data);
    }
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = true;
    if (this.onClose) this.onClose(code, reason);
    if (this.peer && !this.peer.closed) {
      this.peer.closed = true;
      if (this.peer.onClose) this.peer.onClose(code, reason);
    }
  }

  serializeAttachment(obj: unknown) {
    this.attachment = JSON.parse(JSON.stringify(obj));
  }

  deserializeAttachment() {
    return this.attachment;
  }
}

class MockWebSocketPair {
  0: MockSocket;
  1: MockSocket;
  constructor() {
    const client = new MockSocket();
    const server = new MockSocket();
    client.peer = server;
    server.peer = client;
    this[0] = client;
    this[1] = server;
  }
}

interface MockHubRef {
  webSocketMessage(ws: MockSocket, data: string): void;
  webSocketClose(ws: MockSocket): void;
}

function createMockCtx() {
  const socketsByTag = new Map<string, Set<MockSocket>>();
  let hubRef: MockHubRef | null = null;
  return {
    storage: { sql: createSqlAdapter() },
    setHub(h: MockHubRef) {
      hubRef = h;
    },
    setWebSocketAutoResponse() {},
    acceptWebSocket(ws: MockSocket, tags: string[] = []) {
      for (const tag of tags) {
        if (!socketsByTag.has(tag)) socketsByTag.set(tag, new Set());
        socketsByTag.get(tag)?.add(ws);
      }
      ws.onMessage = (data) => hubRef?.webSocketMessage(ws, data);
      ws.onClose = () => {
        for (const tag of tags) socketsByTag.get(tag)?.delete(ws);
        hubRef?.webSocketClose(ws);
      };
    },
    getWebSockets(tag: string) {
      return Array.from(socketsByTag.get(tag) || []).filter((s) => !s.closed);
    },
  };
}

describe("Cloudflare Worker Hub (HubCore)", () => {
  const g = globalThis as Record<string, unknown>;
  const origResponse = globalThis.Response;
  const origWsPair = g.WebSocketPair;
  const origWsReqResPair = g.WebSocketRequestResponsePair;

  beforeAll(() => {
    g.WebSocketPair = MockWebSocketPair;
    g.WebSocketRequestResponsePair = class {
      request: string;
      response: string;
      constructor(req: string, res: string) {
        this.request = req;
        this.response = res;
      }
    };
    g.Response = class MockResponse extends origResponse {
      private _status: number | null;
      webSocket?: MockSocket;
      constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: MockSocket }) {
        if (init && init.status === 101 && init.webSocket) {
          super(null, { status: 200 });
          this._status = 101;
          this.webSocket = init.webSocket;
        } else {
          super(body, init);
          this._status = null;
        }
      }
      override get status() {
        return this._status ?? super.status;
      }
    };
  });

  afterAll(() => {
    g.Response = origResponse;
    if (origWsPair === undefined) delete g.WebSocketPair;
    else g.WebSocketPair = origWsPair;
    if (origWsReqResPair === undefined) delete g.WebSocketRequestResponsePair;
    else g.WebSocketRequestResponsePair = origWsReqResPair;
  });

  it("serves Worker liveness without touching the DO binding", async () => {
    const idFromName = vi.fn();
    const response = await worker.fetch(new Request("https://hub.example/health"), {
      HUB_DO: { idFromName },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ok: true,
      runtime: "cloudflare-workers-do",
      transport: "streamable-http",
    });
    expect(idFromName).not.toHaveBeenCalled();
  });

  const registerOAuth = (body: string, headers?: HeadersInit) =>
    new Request("https://hub.example/oauth/register", { method: "POST", body, headers });
  const clientMetadata = JSON.stringify({ redirect_uris: ["https://client.example/cb"] });

  it("rejects disabled and declared oversized registrations before the DO", async () => {
    const idFromName = vi.fn();
    const binding = { HUB_DO: { idFromName } };
    const disabled = await worker.fetch(registerOAuth(clientMetadata), {
      ...binding,
      OAUTH_DYNAMIC_REGISTRATION: "0",
    });
    expect(disabled.status).toBe(404);
    expect(
      (await worker.fetch(registerOAuth(clientMetadata), { ...binding, OAUTH_ENABLED: "0" }))
        .status,
    ).toBe(404);
    expect(
      (
        await worker.fetch(
          registerOAuth(clientMetadata, {
            "Content-Length": String(MAX_OAUTH_REGISTER_BODY_BYTES + 1),
          }),
          binding,
        )
      ).status,
    ).toBe(413);
    expect(idFromName).not.toHaveBeenCalled();
  });

  it("omits the disabled registration endpoint without disabling static OAuth", async () => {
    const ctx = createMockCtx();
    const hub = new HubCore(ctx, {
      OAUTH_DYNAMIC_REGISTRATION: "0",
      OAUTH_CLIENT_ID: "configured",
      OAUTH_REDIRECT_URIS: "https://client.example/cb",
    });
    const discovery = await hub.fetch(
      new Request("https://hub.example/.well-known/oauth-authorization-server"),
    );
    expect(await discovery.json()).toMatchObject({
      token_endpoint: "https://hub.example/oauth/token",
    });
    expect((await hub.fetch(registerOAuth(clientMetadata))).status).toBe(404);
    expect(ctx.storage.sql.exec("SELECT client_id FROM oauth_clients").toArray()).toEqual([
      { client_id: "configured" },
    ]);
    const discoveryAgain = await hub.fetch(
      new Request("https://hub.example/.well-known/oauth-authorization-server"),
    );
    expect(await discoveryAgain.json()).not.toHaveProperty("registration_endpoint");
  });

  it("does not write for oversized streamed or invalid client metadata", async () => {
    const ctx = createMockCtx();
    const hub = new HubCore(ctx, {});
    const sql = vi.spyOn(ctx.storage.sql, "exec");
    const oversized = new Request("https://hub.example/oauth/register", {
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(MAX_OAUTH_REGISTER_BODY_BYTES + 1));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect((await hub.fetch(oversized)).status).toBe(413);
    expect(
      (
        await hub.fetch(
          registerOAuth(
            JSON.stringify({
              redirect_uris: ["https://client.example/cb"],
              token_endpoint_auth_method: "unsupported",
            }),
          ),
        )
      ).status,
    ).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  it("enforces the registry cap across simultaneous requests and a new DO instance", async () => {
    const ctx = createMockCtx();
    const env = { OAUTH_MAX_CLIENTS: "1" };
    const hub = new HubCore(ctx, env);
    const responses = await Promise.all([
      hub.fetch(registerOAuth(clientMetadata)),
      hub.fetch(registerOAuth(clientMetadata)),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 429]);
    const restarted = new HubCore(ctx, env);
    expect((await restarted.fetch(registerOAuth(clientMetadata))).status).toBe(429);
    expect(ctx.storage.sql.exec("SELECT client_id FROM oauth_clients").toArray()).toHaveLength(1);
    expect(ctx.storage.sql.exec("SELECT id FROM audit_log").toArray()).toHaveLength(1);
  });

  it("supports OAuth 2.1, WebSocket agent transport, MCP dispatch, offline cache, and Fleet Dashboard", async () => {
    const ctx = createMockCtx();
    const env = {
      OAUTH_ENABLED: "1",
      OAUTH_PASSWORD: "super-secret-password",
      HOST_REPL_TOKEN: "static-admin-token",
      NODES_CONFIG: JSON.stringify({
        default_node: "mac",
        local_node: { id: "ignored-local" },
        nodes: [
          {
            id: "mac",
            type: "agent",
            token: "mac-agent-secret",
            description: "MacBook",
            tags: ["macos"],
          },
          { id: "ssh-box", type: "ssh", target: "user@example.com" },
        ],
      }),
    };

    const hub = new HubCore(ctx, env);
    ctx.setHub(hub);

    const req = (pathname: string, init: RequestInit = {}) =>
      new Request(`https://hub.example.workers.dev${pathname}`, init);

    // 2. Unauthorized /mcp returns 401 + WWW-Authenticate
    const unauthRes = await hub.fetch(req("/mcp", { method: "POST", body: "{}" }));
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("www-authenticate") || "").toMatch(/oauth-protected-resource/);

    // 3. Full OAuth 2.1 flow
    const metaRes = await hub.fetch(req("/.well-known/oauth-authorization-server"));
    expect(metaRes.status).toBe(200);
    const meta = await metaRes.json();
    expect(meta.token_endpoint).toBe("https://hub.example.workers.dev/oauth/token");

    const regRes = await hub.fetch(
      req("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Gemini Test Client",
          redirect_uris: ["https://client.example.com/cb"],
          token_endpoint_auth_method: "none",
        }),
      }),
    );
    expect(regRes.status).toBe(201);
    const client = await regRes.json();
    expect(client.client_id.startsWith("mcp_")).toBe(true);

    const codeVerifier = "test_pkce_verifier_string_1234567890_abcdef";
    const codeChallenge = await sha256Base64Url(codeVerifier);

    const authGetRes = await hub.fetch(
      req(
        `/oauth/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(
          "https://client.example.com/cb",
        )}&response_type=code&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&state=xyz`,
      ),
    );
    expect(authGetRes.status).toBe(200);
    const html = await authGetRes.text();
    const csrfMatch = html.match(/name="csrf_token"\s+value="([^"]+)"/);
    expect(csrfMatch).toBeTruthy();
    const csrfToken = csrfMatch?.[1] || "";

    const authPostRes = await hub.fetch(
      req("/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          csrf_token: csrfToken,
          client_id: client.client_id,
          redirect_uri: "https://client.example.com/cb",
          response_type: "code",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
          state: "xyz",
          scope: "mcp:tools",
          password: "super-secret-password",
          decision: "approve",
        }),
      }),
    );
    expect(authPostRes.status).toBe(302);
    const redirectUrl = new URL(authPostRes.headers.get("location") || "");
    const authCode = redirectUrl.searchParams.get("code") || "";
    expect(authCode).toBeTruthy();
    expect(redirectUrl.searchParams.get("state")).toBe("xyz");

    const tokenRes = await hub.fetch(
      req("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode,
          redirect_uri: "https://client.example.com/cb",
          client_id: client.client_id,
          code_verifier: codeVerifier,
        }),
      }),
    );
    expect(tokenRes.status).toBe(200);
    const tokens = await tokenRes.json();
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();

    // 4. WebSocket agent upgrade + ping/pong + ready frame
    const badWs = await hub.fetch(
      req("/agent/ws", { headers: { Upgrade: "websocket", Authorization: "Bearer wrong" } }),
    );
    expect(badWs.status).toBe(401);

    const nodeInfoB64 = Buffer.from(
      JSON.stringify({
        platform: "darwin",
        arch: "arm64",
        hostname: "test-mac",
        default_shell: "/bin/zsh",
      }),
      "utf8",
    ).toString("base64");

    const wsRes = await hub.fetch(
      req("/agent/ws", {
        headers: {
          Upgrade: "websocket",
          Authorization: "Bearer mac-agent-secret",
          "X-Node-Id": "mac",
          "X-Node-Info": nodeInfoB64,
        },
      }),
    );
    expect(wsRes.status).toBe(101);
    const agentClientWs = wsRes.webSocket as MockSocket;
    const readyMsg = JSON.parse(agentClientWs.messages.shift() || "{}");
    expect(readyMsg.type).toBe("ready");
    expect(readyMsg.node_id).toBe("mac");

    agentClientWs.send("ping");
    expect(agentClientWs.messages.shift()).toBe("pong");

    agentClientWs.onMessage = (raw: string) => {
      const msg = JSON.parse(raw);
      if (msg.type === "call") {
        agentClientWs.send(
          JSON.stringify({
            type: "result",
            req_id: msg.req_id,
            ok: true,
            mcpResult: {
              isError: false,
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ ok: true, stdout: `ran:${msg.args.command}` }),
                },
              ],
            },
          }),
        );
      }
    };

    // 5. MCP initialize, list_nodes, and shell_exec dispatch
    const mcpCall = async (body: unknown, extraHeaders: Record<string, string> = {}) => {
      const res = await hub.fetch(
        req("/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokens.access_token}`,
            "Content-Type": "application/json",
            ...extraHeaders,
          },
          body: JSON.stringify(body),
        }),
      );
      return { res, json: res.status === 202 ? null : await res.json() };
    };

    const init = await mcpCall({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(init.res.status).toBe(200);
    const sessionId = init.res.headers.get("mcp-session-id") || "";
    expect(sessionId).toBeTruthy();

    const list = await mcpCall(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_nodes", arguments: {} },
      },
      { "Mcp-Session-Id": sessionId },
    );
    const listPayload = JSON.parse(list.json.result.content[0].text);
    expect(listPayload.online_nodes).toBe(1);
    expect(listPayload.nodes[0].hostname).toBe("test-mac");

    const exec = await mcpCall(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "shell_exec", arguments: { node: "mac", command: "whoami" } },
      },
      { "Mcp-Session-Id": sessionId },
    );
    expect(exec.json.result.isError).toBe(false);
    const execOut = JSON.parse(exec.json.result.content[0].text);
    expect(execOut.stdout).toBe("ran:whoami");

    // 6. Disconnect agent -> offline error & cached node info preserved
    agentClientWs.close();
    const offlineExec = await mcpCall(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "shell_exec", arguments: { command: "whoami" } },
      },
      { "Mcp-Session-Id": sessionId },
    );
    expect(offlineExec.json.result.isError).toBe(true);
    expect(offlineExec.json.result.content[0].text).toMatch(/currently offline/);

    const listAfter = await mcpCall({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "list_nodes", arguments: {} },
    });
    const listAfterPayload = JSON.parse(listAfter.json.result.content[0].text);
    expect(listAfterPayload.online_nodes).toBe(0);
    expect(listAfterPayload.nodes[0].hostname).toBe("test-mac");

    // 7. Dashboard /login, /, and /api/fleet
    const loginPageRes = await hub.fetch(req("/login"));
    expect(loginPageRes.status).toBe(200);
    expect(await loginPageRes.text()).toContain("Host REPL");

    const choices = { cookie: "host_repl_theme=dark; host_repl_lang=zh" };
    const chosenPageRes = await hub.fetch(req("/login", { headers: choices }));
    expect(await chosenPageRes.text()).toContain('<html lang="zh-Hans" data-theme="dark">');

    const fleetRes = await hub.fetch(
      req("/api/fleet", { headers: { Authorization: "Bearer static-admin-token" } }),
    );
    expect(fleetRes.status).toBe(200);
    const fleet = await fleetRes.json();
    expect(fleet.nodes.length).toBe(1);
    expect(fleet.audit.length).toBeGreaterThanOrEqual(3);

    // 8. Refresh token rotation & revoke
    const refreshRes = await hub.fetch(
      req("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: client.client_id,
        }),
      }),
    );
    expect(refreshRes.status).toBe(200);
    const refreshed = await refreshRes.json();
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);

    const revokeRes = await hub.fetch(
      req("/oauth/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: refreshed.access_token }),
      }),
    );
    expect(revokeRes.status).toBe(200);

    const revokedCheck = await hub.fetch(
      req("/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${refreshed.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
      }),
    );
    expect(revokedCheck.status).toBe(401);
  });

  it("keeps each machine's records when another one is busy", async () => {
    const ctx = createMockCtx();
    const hub = new HubCore(ctx, {
      HOST_REPL_TOKEN: "static-admin-token",
      NODES_CONFIG: JSON.stringify({
        default_node: "busy",
        nodes: ["busy", "quiet", "idle"].map((id) => ({ id, type: "agent", token: id })),
      }),
    });
    const fleet = async (query = "") => {
      const res = await hub.fetch(
        new Request(`https://hub.example.workers.dev/api/fleet${query}`, {
          headers: { Authorization: "Bearer static-admin-token" },
        }),
      );
      return (await res.json()) as {
        nodes: { id: string; last_used_at: string | null }[];
        audit: { node?: string; args?: { n: number } }[];
      };
    };
    const run = (node: string, n: number) =>
      hub.writeAudit({ tool: "shell_exec", node, args: { n }, ok: true });

    for (let n = 1; n <= 60; n++) run("quiet", n);
    for (let n = 1; n <= 60; n++) run("gone", n);
    for (let n = 1; n <= 880; n++) run("busy", n);

    const all = await fleet();
    expect(all.audit).toHaveLength(50);
    expect(all.audit[0]?.args?.n).toBe(880);
    const used = Object.fromEntries(all.nodes.map((n) => [n.id, n.last_used_at]));
    expect(used.quiet).toMatch(/^\d{4}-/);
    expect(used.idle).toBeNull();

    const quiet = (await fleet("?node=quiet")).audit.filter((e) => e.node === "quiet");
    expect(quiet.map((e) => e.args?.n)).toEqual(Array.from({ length: 50 }, (_, i) => 60 - i));
    expect((await fleet("?node=idle")).audit).toHaveLength(50);

    const [{ rows }] = ctx.storage.sql.exec("SELECT COUNT(*) AS rows FROM audit_log").toArray() as [
      { rows: number },
    ];
    expect(rows).toBeLessThanOrEqual(500 + 50 * 4);

    run("idle", 1);
    expect((await fleet()).nodes.find((n) => n.id === "idle")?.last_used_at).toMatch(/^\d{4}-/);
  });

  it("records a failed call to the default machine under its name", async () => {
    const hub = new HubCore(createMockCtx(), {
      HOST_REPL_TOKEN: "static-admin-token",
      NODE_ID: "mac",
      NODE_TOKEN: "secret",
    });
    await hub.fetch(
      new Request("https://hub.example.workers.dev/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer static-admin-token", "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "shell_exec", arguments: { command: "whoami" } },
        }),
      }),
    );
    expect(hub.getRecentAudit(1)[0]).toMatchObject({ node: "mac", ok: false });
  });

  it("supports auto-approve enrollment, hashed tokens, zero-disconnect WS, MCP dispatch, conflicts, and node cap", async () => {
    const req = (pathname: string, init: RequestInit = {}) =>
      new Request(`https://hub.example.workers.dev${pathname}`, init);

    // Disabled enrollment -> 403
    const disabledHub = new HubCore(createMockCtx(), { HOST_REPL_TOKEN: "admin" });
    const disabledRes = await disabledHub.fetch(
      req("/agent/register", {
        method: "POST",
        headers: { Authorization: "Bearer anything", "Content-Type": "application/json" },
        body: JSON.stringify({ node_id: "linux" }),
      }),
    );
    expect(disabledRes.status).toBe(403);
    expect(disabledRes.headers.get("cache-control")).toBe("no-store");

    const ctx = createMockCtx();
    const hub = new HubCore(ctx, {
      HOST_REPL_TOKEN: "admin-token",
      ENROLL_TOKEN: "enroll-secret",
      MAX_DYNAMIC_NODES: "2",
      NODES_CONFIG: JSON.stringify({
        default_node: "mac",
        nodes: [{ id: "mac", type: "agent", token: "mac-secret", description: "Mac" }],
      }),
    });
    ctx.setHub(hub);

    // Connect existing static `mac` agent first
    const macWsRes = await hub.fetch(
      req("/agent/ws", {
        headers: {
          Upgrade: "websocket",
          Authorization: "Bearer mac-secret",
          "X-Node-Id": "mac",
        },
      }),
    );
    expect(macWsRes.status).toBe(101);
    const macWs = macWsRes.webSocket as MockSocket;
    expect(macWs.closed).toBe(false);

    // Wrong ENROLL_TOKEN -> 401
    const badTokRes = await hub.fetch(
      req("/agent/register", {
        method: "POST",
        headers: { Authorization: "Bearer wrong", "Content-Type": "application/json" },
        body: JSON.stringify({ node_id: "linux" }),
      }),
    );
    expect(badTokRes.status).toBe(401);

    // Invalid JSON -> 400
    const badJsonRes = await hub.fetch(
      req("/agent/register", {
        method: "POST",
        headers: { Authorization: "Bearer enroll-secret", "Content-Type": "application/json" },
        body: "{not-json",
      }),
    );
    expect(badJsonRes.status).toBe(400);

    // Oversized body (streamed without explicit Content-Length) -> 413
    const bigPayload = JSON.stringify({
      node_id: "big",
      description: "x".repeat(MAX_ENROLL_BODY_BYTES + 100),
    });
    const bigRes = await hub.fetch(
      req("/agent/register", {
        method: "POST",
        headers: { Authorization: "Bearer enroll-secret", "Content-Type": "application/json" },
        body: bigPayload,
      }),
    );
    expect(bigRes.status).toBe(413);

    // Register dynamic `linux` (auto-approved by default)
    const regRes = await hub.fetch(
      req("/agent/register", {
        method: "POST",
        headers: { Authorization: "Bearer enroll-secret", "Content-Type": "application/json" },
        body: JSON.stringify({
          node_id: "Linux",
          description: "GPU box",
          tags: ["linux", "gpu"],
          info: { platform: "linux", arch: "x64", hostname: "gpu-01" },
        }),
      }),
    );
    expect(regRes.status).toBe(201);
    expect(regRes.headers.get("cache-control")).toBe("no-store");
    const reg = await regRes.json();
    expect(reg.ok).toBe(true);
    expect(reg.node_id).toBe("linux");
    expect(reg.status).toBe("active");
    expect(reg.node_token).toMatch(/^nt_/);

    // Raw node_token MUST NOT be stored in SQLite or audit log
    const dbRows = ctx.storage.sql
      .exec("SELECT id, status, token_hash FROM registered_nodes WHERE id = ?", "linux")
      .toArray() as { id: string; status: string; token_hash: string }[];
    expect(dbRows).toHaveLength(1);
    expect(dbRows[0].status).toBe("active");
    expect(dbRows[0].token_hash).toBe(await sha256Hex(reg.node_token));
    expect(dbRows[0].token_hash).not.toContain(reg.node_token);
    const auditDump = JSON.stringify(hub.getRecentAudit(50));
    expect(auditDump).not.toContain(reg.node_token);
    expect(auditDump).not.toContain("enroll-secret");

    // Existing `mac` agent stayed connected throughout enrollment
    expect(macWs.closed).toBe(false);

    // Connect newly enrolled `linux` agent immediately (without X-Node-Id, testing scan-all fallback)
    const linuxWsRes = await hub.fetch(
      req("/agent/ws", {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${reg.node_token}` },
      }),
    );
    expect(linuxWsRes.status).toBe(101);
    const linuxWs = linuxWsRes.webSocket as MockSocket;
    expect(JSON.parse(linuxWs.messages.shift() || "{}")).toEqual({
      type: "ready",
      node_id: "linux",
    });
    expect(macWs.closed).toBe(false);

    linuxWs.onMessage = (raw: string) => {
      const msg = JSON.parse(raw);
      if (msg.type === "call") {
        linuxWs.send(
          JSON.stringify({
            type: "result",
            req_id: msg.req_id,
            ok: true,
            mcpResult: {
              isError: false,
              content: [{ type: "text", text: `linux:${msg.args.command}` }],
            },
          }),
        );
      }
    };

    // MCP list_nodes & dispatch to dynamic node
    const listRes = await hub.fetch(
      req("/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer admin-token", "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_nodes", arguments: {} },
        }),
      }),
    );
    const listPayload = JSON.parse((await listRes.json()).result.content[0].text);
    expect(listPayload.total_nodes).toBe(2);
    expect(listPayload.online_nodes).toBe(2);
    expect(listPayload.pending_nodes).toBe(0);
    expect(listPayload.nodes.find((n: { id: string }) => n.id === "mac")).toMatchObject({
      source: "static",
      status: "active",
    });
    expect(listPayload.nodes.find((n: { id: string }) => n.id === "linux")).toMatchObject({
      source: "dynamic",
      status: "active",
      hostname: "gpu-01",
    });

    const execRes = await hub.fetch(
      req("/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer admin-token", "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "shell_exec", arguments: { node: "linux", command: "uname -a" } },
        }),
      }),
    );
    expect((await execRes.json()).result.content[0].text).toBe("linux:uname -a");

    // 409 conflict on duplicate dynamic node and static node
    const dupDyn = await hub.fetch(
      req("/agent/register", {
        method: "POST",
        headers: { Authorization: "Bearer enroll-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ node_id: "linux" }),
      }),
    );
    expect(dupDyn.status).toBe(409);

    const dupStatic = await hub.fetch(
      req("/agent/register", {
        method: "POST",
        headers: { Authorization: "Bearer enroll-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ node_id: "mac" }),
      }),
    );
    expect(dupStatic.status).toBe(409);

    // 2nd dynamic node succeeds; 3rd hits MAX_DYNAMIC_NODES=2 -> 429
    const second = await hub.fetch(
      req("/agent/register", {
        method: "POST",
        headers: { Authorization: "Bearer enroll-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "Win Box 02" }),
      }),
    );
    expect(second.status).toBe(201);
    expect((await second.json()).node_id).toBe("win-box-02");

    const third = await hub.fetch(
      req("/agent/register", {
        method: "POST",
        headers: { Authorization: "Bearer enroll-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ node_id: "third" }),
      }),
    );
    expect(third.status).toBe(429);
  });

  it("enforces manual approval flow when ENROLL_AUTO_APPROVE=0", async () => {
    const req = (pathname: string, init: RequestInit = {}) =>
      new Request(`https://hub.example.workers.dev${pathname}`, init);
    const ctx = createMockCtx();
    const hub = new HubCore(ctx, {
      HOST_REPL_TOKEN: "admin-token",
      ENROLL_TOKEN: "enroll-secret",
      ENROLL_AUTO_APPROVE: "0",
      NODE_ID: "mac",
      NODE_TOKEN: "mac-secret",
    });
    ctx.setHub(hub);

    const regRes = await hub.fetch(
      req("/agent/register", {
        method: "POST",
        headers: { Authorization: "Bearer enroll-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ node_id: "edge-1", info: { hostname: "edge-host" } }),
      }),
    );
    expect(regRes.status).toBe(201);
    const reg = await regRes.json();
    expect(reg.status).toBe("pending");

    // Pending WS connect -> 403 (both with X-Node-Id and without)
    const pendingWs = await hub.fetch(
      req("/agent/ws", {
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${reg.node_token}`,
          "X-Node-Id": "edge-1",
        },
      }),
    );
    expect(pendingWs.status).toBe(403);
    expect(await pendingWs.text()).toContain("pending approval");

    // Excluded from MCP list_nodes; resolveNodeId throws
    const listed = hub.listNodes();
    expect(listed.total_nodes).toBe(1);
    expect(listed.pending_nodes).toBe(1);
    expect(listed.nodes.map((n: { id: string }) => n.id)).toEqual(["mac"]);
    expect(() => hub.resolveNodeId("edge-1")).toThrow(/pending approval/);
    expect(() => hub.resolveNodeId("missing")).toThrow(/Available nodes: mac$/);

    // Included in /api/fleet and GET /api/nodes
    const fleet = await (
      await hub.fetch(req("/api/fleet", { headers: { Authorization: "Bearer admin-token" } }))
    ).json();
    expect(fleet.hub.total_nodes).toBe(1);
    expect(fleet.hub.pending_nodes).toBe(1);
    expect(fleet.hub.features).toEqual({
      dynamic_nodes: true,
      enroll_enabled: true,
      enroll_auto_approve: false,
    });
    expect(fleet.nodes.map((n: { id: string }) => n.id)).toEqual(["mac", "edge-1"]);
    expect(fleet.nodes[1]).toMatchObject({ source: "dynamic", status: "pending", online: false });

    const apiNodesRes = await hub.fetch(
      req("/api/nodes", { headers: { Authorization: "Bearer admin-token" } }),
    );
    expect(apiNodesRes.status).toBe(200);
    expect(apiNodesRes.headers.get("cache-control")).toBe("no-store");
    const apiNodes = await apiNodesRes.json();
    expect(apiNodes.pending_nodes).toBe(1);
    expect(apiNodes.dynamic_count).toBe(1);
    expect(apiNodes.max_dynamic_nodes).toBe(50);
    expect(apiNodes.nodes).toHaveLength(2);

    // Pending node cannot be set as default -> 409
    const badDefault = await hub.fetch(
      req("/api/nodes/edge-1/default", {
        method: "POST",
        headers: { Authorization: "Bearer admin-token" },
      }),
    );
    expect(badDefault.status).toBe(409);

    // Approve -> 200 (and idempotent on second call)
    const approveRes = await hub.fetch(
      req("/api/nodes/edge-1/approve", {
        method: "POST",
        headers: { Authorization: "Bearer admin-token" },
      }),
    );
    expect(approveRes.status).toBe(200);
    expect(approveRes.headers.get("cache-control")).toBe("no-store");
    expect(await approveRes.json()).toEqual({
      ok: true,
      node_id: "edge-1",
      status: "active",
      default_node: "mac",
    });

    const approveAgain = await hub.fetch(
      req("/api/nodes/edge-1/approve", {
        method: "POST",
        headers: { Authorization: "Bearer admin-token" },
      }),
    );
    expect(approveAgain.status).toBe(200);

    // Now WS connects with 101
    const okWs = await hub.fetch(
      req("/agent/ws", {
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${reg.node_token}`,
          "X-Node-Id": "edge-1",
        },
      }),
    );
    expect(okWs.status).toBe(101);
  });

  it("rotates tokens, deletes nodes with 4003 close code, protects static nodes, and persists default across DO hibernation", async () => {
    const req = (pathname: string, init: RequestInit = {}) =>
      new Request(`https://hub.example.workers.dev${pathname}`, init);
    const ctx = createMockCtx();
    const env = {
      HOST_REPL_TOKEN: "admin-token",
      ENROLL_TOKEN: "enroll-secret",
      NODE_ID: "mac",
      NODE_TOKEN: "mac-secret",
    };
    const hub = new HubCore(ctx, env);
    ctx.setHub(hub);
    const adminHeaders = { Authorization: "Bearer admin-token" };

    // Connect static `mac` so we verify it is never disconnected by dynamic ops
    const macWs = (
      await hub.fetch(
        req("/agent/ws", {
          headers: { Upgrade: "websocket", Authorization: "Bearer mac-secret", "X-Node-Id": "mac" },
        }),
      )
    ).webSocket as MockSocket;

    // Enroll & connect `box.1`
    const reg = await (
      await hub.fetch(
        req("/agent/register", {
          method: "POST",
          headers: { Authorization: "Bearer enroll-secret", "Content-Type": "application/json" },
          body: JSON.stringify({ node_id: "box.1", info: { hostname: "box-one" } }),
        }),
      )
    ).json();
    const boxWs1 = (
      await hub.fetch(
        req("/agent/ws", {
          headers: {
            Upgrade: "websocket",
            Authorization: `Bearer ${reg.node_token}`,
            "X-Node-Id": "box.1",
          },
        }),
      )
    ).webSocket as MockSocket;
    let closeCode1 = 0;
    boxWs1.onClose = (code) => {
      closeCode1 = code;
    };

    // Set `box.1` as default and verify persistence across DO restart / hibernation
    const setDefRes = await hub.fetch(
      req("/api/nodes/box.1/default", { method: "POST", headers: adminHeaders }),
    );
    expect(setDefRes.status).toBe(200);
    expect(await setDefRes.json()).toEqual({ ok: true, default_node: "box.1" });

    const hibernatedHub = new HubCore(ctx, env);
    ctx.setHub(hibernatedHub);
    expect(hibernatedHub.listNodes().default_node).toBe("box.1");
    expect(hibernatedHub.listNodes().nodes.map((n: { id: string }) => n.id)).toEqual([
      "mac",
      "box.1",
    ]);

    // Rotate token -> closes old WS with 4003, rejects old token, accepts new token
    const rotRes = await hibernatedHub.fetch(
      req("/api/nodes/box.1/rotate-token", { method: "POST", headers: adminHeaders }),
    );
    expect(rotRes.status).toBe(200);
    expect(rotRes.headers.get("cache-control")).toBe("no-store");
    const rot = await rotRes.json();
    expect(rot.ok).toBe(true);
    expect(rot.node_token).toMatch(/^nt_/);
    expect(rot.node_token).not.toBe(reg.node_token);
    expect(closeCode1).toBe(AGENT_CLOSE_CODE_REVOKED);
    expect(macWs.closed).toBe(false);

    const oldWsRes = await hibernatedHub.fetch(
      req("/agent/ws", {
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${reg.node_token}`,
          "X-Node-Id": "box.1",
        },
      }),
    );
    expect(oldWsRes.status).toBe(401);

    const newWsRes = await hibernatedHub.fetch(
      req("/agent/ws", {
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${rot.node_token}`,
          "X-Node-Id": "box.1",
        },
      }),
    );
    expect(newWsRes.status).toBe(101);
    const boxWs2 = newWsRes.webSocket as MockSocket;
    let closeCode2 = 0;
    boxWs2.onClose = (code) => {
      closeCode2 = code;
    };

    // Static node approve/rotate/delete -> 400; unknown -> 404; malformed URI -> 400
    expect(
      (
        await hibernatedHub.fetch(
          req("/api/nodes/mac/approve", { method: "POST", headers: adminHeaders }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await hibernatedHub.fetch(
          req("/api/nodes/mac/rotate-token", { method: "POST", headers: adminHeaders }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await hibernatedHub.fetch(
          req("/api/nodes/mac", { method: "DELETE", headers: adminHeaders }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await hibernatedHub.fetch(
          req("/api/nodes/nope", { method: "DELETE", headers: adminHeaders }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await hibernatedHub.fetch(
          req("/api/nodes/%E0%A4%A", { method: "DELETE", headers: adminHeaders }),
        )
      ).status,
    ).toBe(400);

    // Delete `box.1` -> closes WS with 4003, wipes cache & persisted default, falls back to `mac`
    const delRes = await hibernatedHub.fetch(
      req("/api/nodes/box.1", { method: "DELETE", headers: adminHeaders }),
    );
    expect(delRes.status).toBe(200);
    expect(delRes.headers.get("cache-control")).toBe("no-store");
    expect(await delRes.json()).toEqual({
      ok: true,
      node_id: "box.1",
      removed: true,
      default_node: "mac",
    });
    expect(closeCode2).toBe(AGENT_CLOSE_CODE_REVOKED);
    expect(macWs.closed).toBe(false);
    expect(
      ctx.storage.sql.exec("SELECT id FROM registered_nodes WHERE id = ?", "box.1").toArray(),
    ).toHaveLength(0);
    expect(
      ctx.storage.sql
        .exec("SELECT node_id FROM node_info_cache WHERE node_id = ?", "box.1")
        .toArray(),
    ).toHaveLength(0);
    expect(
      ctx.storage.sql.exec("SELECT value FROM hub_meta WHERE key = 'default_node'").toArray(),
    ).toHaveLength(0);

    // Rotated token never leaked to audit log
    expect(JSON.stringify(hibernatedHub.getRecentAudit(50))).not.toContain(rot.node_token);
  });

  it("enforces auth and same-origin CSRF checks on cookie-authed /api/nodes mutations", async () => {
    const req = (pathname: string, init: RequestInit = {}) =>
      new Request(`https://hub.example.workers.dev${pathname}`, init);
    const ctx = createMockCtx();
    const hub = new HubCore(ctx, {
      OAUTH_PASSWORD: "dash-password",
      HOST_REPL_TOKEN: "admin-token",
      ENROLL_TOKEN: "enroll-secret",
      NODE_ID: "mac",
      NODE_TOKEN: "mac-secret",
    });

    // Unauthenticated -> 401
    expect((await hub.fetch(req("/api/nodes"))).status).toBe(401);
    expect((await hub.fetch(req("/api/nodes/mac/default", { method: "POST" }))).status).toBe(401);

    // Login to acquire session cookie
    const loginRes = await hub.fetch(
      req("/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ password: "dash-password" }),
      }),
    );
    expect(loginRes.status).toBe(302);
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
    expect(cookie).toContain("host_repl_ui_session=");

    // Cross-origin cookie mutation -> 403
    const crossOrigin = await hub.fetch(
      req("/api/nodes/mac/default", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://evil.example" },
      }),
    );
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toEqual({
      ok: false,
      error: "Cross-origin request rejected.",
    });

    // Same-origin cookie mutation -> 200
    const sameOrigin = await hub.fetch(
      req("/api/nodes/mac/default", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://hub.example.workers.dev" },
      }),
    );
    expect(sameOrigin.status).toBe(200);

    // Cookie mutation without Origin header -> 200
    const noOrigin = await hub.fetch(
      req("/api/nodes/mac/default", {
        method: "POST",
        headers: { Cookie: cookie },
      }),
    );
    expect(noOrigin.status).toBe(200);

    // Bearer-authed mutation (even with session cookie + cross-origin Origin) -> 200
    const bearerCross = await hub.fetch(
      req("/api/nodes/mac/default", {
        method: "POST",
        headers: {
          Cookie: cookie,
          Authorization: "Bearer admin-token",
          Origin: "https://evil.example",
        },
      }),
    );
    expect(bearerCross.status).toBe(200);
  });

  it("blocks invalid preflight requests in worker entry before touching HUB_DO", async () => {
    // @ts-expect-error Worker ESM entry has no TypeScript declarations
    const { default: workerEntry } = await import("../worker/src/index.mjs");
    const stubFetch = vi.fn(async () => new Response("forwarded", { status: 200 }));
    const idFromName = vi.fn(() => "main-id");
    const get = vi.fn(() => ({ fetch: stubFetch }));
    const env = { ENROLL_TOKEN: "enroll-secret", HUB_DO: { idFromName, get } };
    const base = "https://hub.example.workers.dev";

    const optRes = await workerEntry.fetch(new Request(`${base}/mcp`, { method: "OPTIONS" }), env);
    expect(optRes.status).toBe(204);

    const badReg = await workerEntry.fetch(
      new Request(`${base}/agent/register`, {
        method: "POST",
        headers: { Authorization: "Bearer bad" },
        body: "{}",
      }),
      env,
    );
    expect(badReg.status).toBe(401);

    const disabledReg = await workerEntry.fetch(
      new Request(`${base}/agent/register`, { method: "POST", body: "{}" }),
      { HUB_DO: { idFromName, get } },
    );
    expect(disabledReg.status).toBe(403);

    const badWs = await workerEntry.fetch(new Request(`${base}/agent/ws`), env);
    expect(badWs.status).toBe(426);

    const unauthWs = await workerEntry.fetch(
      new Request(`${base}/agent/ws`, { headers: { Upgrade: "websocket" } }),
      env,
    );
    expect(unauthWs.status).toBe(401);

    expect(idFromName).not.toHaveBeenCalled();
    expect(stubFetch).not.toHaveBeenCalled();

    // Valid enrollment passes through to the DO stub
    const okReg = await workerEntry.fetch(
      new Request(`${base}/agent/register`, {
        method: "POST",
        headers: { Authorization: "Bearer enroll-secret" },
        body: '{"node_id":"ok"}',
      }),
      env,
    );
    expect(okReg.status).toBe(200);
    expect(idFromName).toHaveBeenCalledWith("main");
    expect(stubFetch).toHaveBeenCalledTimes(1);
  });

  it("lists and revokes OAuth clients via /api/oauth/clients", async () => {
    const ctx = createMockCtx();
    const hub = new HubCore(ctx, { HOST_REPL_TOKEN: "admin-secret" });
    const regResp = await hub.fetch(
      new Request("https://hub.example/oauth/register", {
        method: "POST",
        body: JSON.stringify({
          client_name: "Antigravity Test",
          redirect_uris: ["https://antigravity.google/oauth-callback"],
        }),
      }),
    );
    expect(regResp.status).toBe(201);
    const reg = (await regResp.json()) as { client_id: string };

    // Unauthorized request rejected
    expect((await hub.fetch(new Request("https://hub.example/api/oauth/clients"))).status).toBe(
      401,
    );

    const authHeaders = { Authorization: "Bearer admin-secret" };
    const listResp = await hub.fetch(
      new Request("https://hub.example/api/oauth/clients", { headers: authHeaders }),
    );
    expect(listResp.status).toBe(200);
    const listBody = (await listResp.json()) as {
      ok: boolean;
      enabled: boolean;
      clients: Array<{ client_id: string; client_name: string; active_tokens: number }>;
    };
    expect(listBody.ok).toBe(true);
    expect(listBody.enabled).toBe(true);
    expect(
      listBody.clients.some(
        (c) => c.client_id === reg.client_id && c.client_name === "Antigravity Test",
      ),
    ).toBe(true);

    const delResp = await hub.fetch(
      new Request(`https://hub.example/api/oauth/clients/${encodeURIComponent(reg.client_id)}`, {
        method: "DELETE",
        headers: authHeaders,
      }),
    );
    expect(delResp.status).toBe(200);
    const delBody = (await delResp.json()) as { ok: boolean; removed_client: boolean };
    expect(delBody.ok).toBe(true);
    expect(delBody.removed_client).toBe(true);

    const missingResp = await hub.fetch(
      new Request(`https://hub.example/api/oauth/clients/${encodeURIComponent(reg.client_id)}`, {
        method: "DELETE",
        headers: authHeaders,
      }),
    );
    expect(missingResp.status).toBe(404);
  });

  it("creates an active dynamic node via POST /api/nodes", async () => {
    const ctx = createMockCtx();
    const hub = new HubCore(ctx, { HOST_REPL_TOKEN: "admin-secret" });
    const reqInit = {
      method: "POST",
      body: JSON.stringify({
        node_id: "mi18-test",
        description: "Xiaomi 18",
        tags: ["android", "arm64"],
      }),
    };

    expect((await hub.fetch(new Request("https://hub.example/api/nodes", reqInit))).status).toBe(
      401,
    );

    const authHeaders = { Authorization: "Bearer admin-secret" };
    const createResp = await hub.fetch(
      new Request("https://hub.example/api/nodes", { ...reqInit, headers: authHeaders }),
    );
    expect(createResp.status).toBe(201);
    const created = (await createResp.json()) as {
      ok: boolean;
      node_id: string;
      node_token: string;
      status: string;
    };
    expect(created.ok).toBe(true);
    expect(created.node_id).toBe("mi18-test");
    expect(created.status).toBe("active");
    expect(created.node_token.startsWith("nt_")).toBe(true);

    const dupResp = await hub.fetch(
      new Request("https://hub.example/api/nodes", { ...reqInit, headers: authHeaders }),
    );
    expect(dupResp.status).toBe(409);
  });

  it("attributes MCP calls, tracks last_used_at/request_count, updates aliases, and cleans up unused clients", async () => {
    const ctx = createMockCtx();
    const env = {
      HOST_REPL_TOKEN: "admin-secret",
      OAUTH_PASSWORD: "pw",
      OAUTH_CLIENT_ID: "static-env-client",
      OAUTH_REDIRECT_URIS: "https://static.example/callback",
    };
    const hub = new HubCore(ctx, env);
    const adminHeaders = { Authorization: "Bearer admin-secret" };

    // Register two DCR clients: one will get tokens, one stays unused.
    const regActiveResp = await hub.fetch(
      new Request("https://hub.example/oauth/register", {
        method: "POST",
        body: JSON.stringify({
          client_name: "Antigravity",
          redirect_uris: ["https://antigravity.google/oauth-callback"],
        }),
      }),
    );
    const regActive = (await regActiveResp.json()) as { client_id: string };

    const regUnusedResp = await hub.fetch(
      new Request("https://hub.example/oauth/register", {
        method: "POST",
        body: JSON.stringify({
          client_name: "Antigravity",
          redirect_uris: ["https://antigravity.google/other-callback"],
        }),
      }),
    );
    const regUnused = (await regUnusedResp.json()) as { client_id: string };

    // Authorize + exchange token for regActive.
    const verifier = "pkce-verifier-worker-attribution-1234567890";
    const challenge = await sha256Base64Url(verifier);
    const authGet = await hub.fetch(
      new Request(
        `https://hub.example/oauth/authorize?response_type=code&client_id=${encodeURIComponent(regActive.client_id)}&redirect_uri=${encodeURIComponent("https://antigravity.google/oauth-callback")}&code_challenge=${challenge}&code_challenge_method=S256&state=s1`,
      ),
    );
    const html = await authGet.text();
    const csrf = /name="csrf_token" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const authPost = await hub.fetch(
      new Request("https://hub.example/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          csrf_token: csrf,
          client_id: regActive.client_id,
          redirect_uri: "https://antigravity.google/oauth-callback",
          response_type: "code",
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: "s1",
          scope: "mcp:tools",
          decision: "approve",
          password: "pw",
        }),
      }),
    );
    const code = new URL(authPost.headers.get("location") || "").searchParams.get("code") || "";
    const tokResp = await hub.fetch(
      new Request("https://hub.example/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: regActive.client_id,
          redirect_uri: "https://antigravity.google/oauth-callback",
          code_verifier: verifier,
        }),
      }),
    );
    const tok = (await tokResp.json()) as { access_token: string };

    // Call /mcp with OAuth token (before alias).
    const mcpCall1 = await hub.fetch(
      new Request("https://hub.example/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tok.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_nodes", arguments: {} },
        }),
      }),
    );
    expect(mcpCall1.status).toBe(200);

    // Update alias for active DCR client and for static client; reject invalid alias/unknown id.
    const badAliasResp = await hub.fetch(
      new Request(
        `https://hub.example/api/oauth/clients/${encodeURIComponent(regActive.client_id)}`,
        {
          method: "PATCH",
          headers: { ...adminHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ alias: 123 }),
        },
      ),
    );
    expect(badAliasResp.status).toBe(400);

    const missingAliasResp = await hub.fetch(
      new Request("https://hub.example/api/oauth/clients/missing-id", {
        method: "PATCH",
        headers: { ...adminHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ alias: "Nope" }),
      }),
    );
    expect(missingAliasResp.status).toBe(404);

    const patchActive = await hub.fetch(
      new Request(
        `https://hub.example/api/oauth/clients/${encodeURIComponent(regActive.client_id)}`,
        {
          method: "PATCH",
          headers: { ...adminHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ alias: "MacBook Pro" }),
        },
      ),
    );
    expect(patchActive.status).toBe(200);
    expect(await patchActive.json()).toMatchObject({
      ok: true,
      client_id: regActive.client_id,
      client_name: "Antigravity",
      alias: "MacBook Pro",
    });

    const patchStatic = await hub.fetch(
      new Request("https://hub.example/api/oauth/clients/static-env-client", {
        method: "PATCH",
        headers: { ...adminHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ alias: "Home Server" }),
      }),
    );
    expect(patchStatic.status).toBe(200);

    // Call /mcp with OAuth token (after alias) and with static token.
    await hub.fetch(
      new Request("https://hub.example/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tok.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "list_nodes", arguments: {} },
        }),
      }),
    );
    await hub.fetch(
      new Request("https://hub.example/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer admin-secret",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_nodes", arguments: {} },
        }),
      }),
    );

    // Re-instantiate HubCore to verify static client alias & metadata persist across restarts.
    const hubRestarted = new HubCore(ctx, env);
    const listResp = await hubRestarted.fetch(
      new Request("https://hub.example/api/oauth/clients", { headers: adminHeaders }),
    );
    const listBody = (await listResp.json()) as {
      clients: Array<{
        client_id: string;
        alias: string | null;
        is_static: boolean;
        last_used_at: number | null;
        request_count: number;
        active_tokens: number;
      }>;
    };
    const activeEntry = listBody.clients.find((c) => c.client_id === regActive.client_id);
    const staticEntry = listBody.clients.find((c) => c.client_id === "static-env-client");
    const unusedEntry = listBody.clients.find((c) => c.client_id === regUnused.client_id);
    expect(activeEntry?.alias).toBe("MacBook Pro");
    expect(activeEntry?.request_count).toBe(2);
    expect(typeof activeEntry?.last_used_at).toBe("number");
    expect(staticEntry?.is_static).toBe(true);
    expect(staticEntry?.alias).toBe("Home Server");
    expect(unusedEntry?.last_used_at).toBeNull();
    expect(unusedEntry?.request_count).toBe(0);

    // Audit log records caller attribution for OAuth (with and without alias) and static token.
    const fleetResp = await hubRestarted.fetch(
      new Request("https://hub.example/api/fleet", { headers: adminHeaders }),
    );
    const fleet = (await fleetResp.json()) as {
      audit: Array<{
        tool?: string;
        auth_type?: string;
        client_id?: string;
        client_name?: string;
        client_alias?: string;
      }>;
    };
    const toolEntries = fleet.audit.filter((a) => a.tool === "list_nodes");
    expect(toolEntries[0]).toMatchObject({ auth_type: "static_token" });
    expect(toolEntries[1]).toMatchObject({
      auth_type: "oauth",
      client_id: regActive.client_id,
      client_name: "Antigravity",
      client_alias: "MacBook Pro",
    });
    expect(toolEntries[2]).toMatchObject({
      auth_type: "oauth",
      client_id: regActive.client_id,
      client_name: "Antigravity",
    });
    expect(toolEntries[2]?.client_alias).toBeUndefined();

    // Cleanup removes 0-token DCR client, preserves active DCR client and 0-token static client.
    const cleanupResp = await hubRestarted.fetch(
      new Request("https://hub.example/api/oauth/clients/cleanup", {
        method: "POST",
        headers: adminHeaders,
      }),
    );
    expect(cleanupResp.status).toBe(200);
    expect(await cleanupResp.json()).toEqual({
      ok: true,
      removed_count: 1,
      removed_client_ids: [regUnused.client_id],
    });

    const afterCleanup = (await (
      await hubRestarted.fetch(
        new Request("https://hub.example/api/oauth/clients", { headers: adminHeaders }),
      )
    ).json()) as { clients: Array<{ client_id: string }> };
    expect(afterCleanup.clients.map((c) => c.client_id).sort()).toEqual(
      [regActive.client_id, "static-env-client"].sort(),
    );

    // Clearing alias sets it back to null.
    const clearAlias = await hubRestarted.fetch(
      new Request(
        `https://hub.example/api/oauth/clients/${encodeURIComponent(regActive.client_id)}`,
        {
          method: "PATCH",
          headers: { ...adminHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ alias: "   " }),
        },
      ),
    );
    expect(clearAlias.status).toBe(200);
    expect(await clearAlias.json()).toMatchObject({ ok: true, alias: null });
  });
});
