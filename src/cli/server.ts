#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { ExternalIdpAuth } from "../auth/external-idp.js";
import { InboundOAuthServer } from "../auth/oauth-server.js";
import { NodeRegistry } from "../hub/registry.js";
import { AuditLogger, type CallerIdentity } from "../infra/audit.js";
import { createBearerVerifier, readTokenOrThrow } from "../infra/auth.js";
import { loadConfig } from "../infra/config.js";
import { createMcpServer } from "../mcp/server.js";
import { UpstreamMcpManager } from "../mcp/upstream/manager.js";
import { BgWakeManager } from "../runtime/bg-wake.js";
import { createEphemeralImageRoutes, EphemeralImageStore } from "../runtime/ephemeral-images.js";
import { JsReplRuntime } from "../runtime/js-repl.js";
import { ShellRuntime } from "../runtime/shell.js";
import { hydrateProcessEnvFromUserShell, type ShellEnvStatus } from "../runtime/shell-env.js";
import { FleetDashboardUI } from "../ui/dashboard.js";
import { prefsOf } from "../ui/request-prefs.js";
import { renderMessagePage } from "../ui/templates.js";

const config = loadConfig();
const stdioMode = process.argv.includes("--stdio");
const startedAt = Date.now();

let shellEnvStatus: ShellEnvStatus = {
  loaded: false,
  skipped: false,
  shell: config.defaultShell,
  duration_ms: 0,
  var_count: 0,
  error: null,
};

const shellEnvReady = hydrateProcessEnvFromUserShell({
  shell: config.defaultShell,
  disabled: !config.inheritShellEnv,
  timeoutMs: config.shellEnvTimeoutMs,
}).then((status) => {
  shellEnvStatus = status;
  if (!status.loaded && !status.skipped && status.error) {
    console.error(
      `[host-repl-mcp] Failed to inherit user shell env (${status.shell}): ${status.error}`,
    );
  }
  return status;
});

const shellRuntime = new ShellRuntime({
  isShellEnvLoaded: () => shellEnvStatus.loaded,
});
const upstreamMcp = new UpstreamMcpManager({
  stateDir: config.stateDir,
  configPath: config.mcpConfigPath,
  callbackBaseUrl: config.publicUrl
    ? config.publicUrl.replace(/\/+$/, "")
    : `http://${config.host}:${config.port}`,
});
const jsRepl = new JsReplRuntime({
  extraGlobals: {
    mcp: upstreamMcp.createReplNamespace(),
  },
});
const auditLogger = new AuditLogger(config.stateDir, config.auditEnabled);
const nodeRegistry = new NodeRegistry({
  configPath: config.hub.nodesConfigPath,
  hubMode: config.hub.hubMode,
  localNodeId: config.hub.localNodeId,
  localNodeDesc: config.hub.localNodeDesc,
  localDefaultShell: shellRuntime.getStats().default_shell,
  probeIntervalMs: config.hub.probeIntervalMs,
  probeTimeoutMs: config.hub.probeTimeoutMs,
  auditLogger,
  dynamicNodesPath: config.hub.dynamicNodesPath,
  enrollToken: config.hub.enrollToken,
  enrollAutoApprove: config.hub.enrollAutoApprove,
  maxDynamicNodes: config.hub.maxDynamicNodes,
});

const bgWakeManager = new BgWakeManager({ auditLogger });
const ephemeralImages = stdioMode ? undefined : EphemeralImageStore.fromEnv();

const makeMcpServer = () =>
  createMcpServer({
    shellRuntime,
    jsRepl,
    auditLogger,
    startedAt,
    port: stdioMode ? null : config.port,
    shellEnvReady,
    getShellEnvStatus: () => ({ ...shellEnvStatus }),
    getUpstreamMcpStatus: () => upstreamMcp.status(),
    nodeRegistry: nodeRegistry.enabled ? nodeRegistry : undefined,
    bgWakeManager,
    localNodeId: config.hub.localNodeId,
    ephemeralImages,
    publicUrl: config.publicUrl,
  });

if (stdioMode) {
  const server = makeMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stdin.on("close", () => {
    bgWakeManager.cleanupAll();
    shellRuntime.cleanupAll();
    void nodeRegistry.cleanupAll();
    upstreamMcp.closeAll().finally(() => process.exit(0));
  });
} else {
  let token: string;
  try {
    token = readTokenOrThrow(config.tokenPath);
  } catch (err) {
    console.error(`[host-repl-mcp] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const verifyStaticBearer = createBearerVerifier(token);
  const externalIdp = new ExternalIdpAuth({
    ...config.idp,
    publicUrl: config.publicUrl,
  });
  const allowPasswordLogin = Boolean(config.oauthServer.password || !externalIdp.enabled);

  let fleetUiRef: FleetDashboardUI | null = null;
  const inboundOAuth = new InboundOAuthServer({
    enabled: config.oauthServer.enabled,
    stateDir: config.stateDir,
    publicUrl: config.publicUrl,
    password: config.oauthServer.password,
    allowPassword: allowPasswordLogin,
    externalIdp: externalIdp.enabled ? externalIdp : null,
    getBrowserSession: (c) => fleetUiRef?.getSession(c) ?? { authenticated: false },
    accessTokenTtlSec: config.oauthServer.accessTokenTtlSec,
    refreshTokenTtlSec: config.oauthServer.refreshTokenTtlSec,
    staticClient: config.oauthServer.staticClient,
  });
  const authenticateBearer = (
    authHeader: string | undefined,
    options?: { recordUsage?: boolean },
  ): CallerIdentity | null => {
    if (verifyStaticBearer(authHeader)) {
      return {
        auth_type: "static_token",
        client_id: null,
        client_name: null,
        alias: null,
      };
    }
    return inboundOAuth.validateAccessToken(authHeader, options);
  };
  const isAuthorized = (authHeader: string | undefined) =>
    Boolean(authenticateBearer(authHeader, { recordUsage: false }));
  const fleetUi = new FleetDashboardUI({
    oauthProvider: inboundOAuth,
    nodeRegistry,
    auditLogger,
    externalIdp: externalIdp.enabled ? externalIdp : null,
    allowPassword: allowPasswordLogin,
    staticToken: token,
    startedAt,
    isAuthorized,
    getStats: () => ({
      activeSessions: sessions.size,
      shell: shellRuntime.getStats(),
      jsRepl: jsRepl.getStats(),
    }),
    getLocalLiveState: () => ({
      bg_jobs: shellRuntime.getLiveBgJobs(),
      js_sessions: jsRepl.getLiveSessions(),
    }),
  });
  fleetUiRef = fleetUi;
  const MAX_MCP_SESSIONS = 256;
  const sessions = new Map<
    string,
    { transport: WebStandardStreamableHTTPServerTransport; server: McpServer }
  >();
  const rehydrating = new Map<
    string,
    Promise<{ transport: WebStandardStreamableHTTPServerTransport; server: McpServer }>
  >();

  function touchSession(
    id: string,
    entry: { transport: WebStandardStreamableHTTPServerTransport; server: McpServer },
  ) {
    sessions.delete(id);
    sessions.set(id, entry);
    while (sessions.size > MAX_MCP_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (!oldestKey || oldestKey === id) break;
      const oldest = sessions.get(oldestKey);
      sessions.delete(oldestKey);
      oldest?.transport.close().catch(() => {});
    }
  }

  function isValidSessionId(id: string): boolean {
    return id.length > 0 && id.length <= 256 && /^[\x21-\x7E]+$/.test(id);
  }

  async function rehydrateSession(
    sessionId: string,
    protocolVersion?: string,
  ): Promise<{ transport: WebStandardStreamableHTTPServerTransport; server: McpServer }> {
    const existing = sessions.get(sessionId);
    if (existing) {
      touchSession(sessionId, existing);
      return existing;
    }
    const pending = rehydrating.get(sessionId);
    if (pending) return pending;

    const promise = (async () => {
      const mcpServer = makeMcpServer();
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => sessionId,
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          touchSession(id, { transport, server: mcpServer });
        },
        onsessionclosed: (id) => {
          sessions.delete(id);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) {
          sessions.delete(transport.sessionId);
        }
      };
      await mcpServer.connect(transport);

      const ver = protocolVersion || "2025-03-26";
      const initReq = new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
      });
      const initRes = await transport.handleRequest(initReq, {
        parsedBody: {
          jsonrpc: "2.0",
          id: "rehydrate-init",
          method: "initialize",
          params: {
            protocolVersion: ver,
            capabilities: {},
            clientInfo: { name: "rehydrated-client", version: "1.0.0" },
          },
        },
      });
      if (!initRes.ok) {
        throw new Error(`Failed to rehydrate MCP session (${initRes.status})`);
      }

      const notifReq = new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
          "mcp-protocol-version": ver,
        },
      });
      await transport.handleRequest(notifReq, {
        parsedBody: { jsonrpc: "2.0", method: "notifications/initialized" },
      });

      const entry = { transport, server: mcpServer };
      touchSession(sessionId, entry);
      return entry;
    })();

    rehydrating.set(sessionId, promise);
    try {
      return await promise;
    } finally {
      rehydrating.delete(sessionId);
    }
  }

  const app = new Hono();

  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: [
        "Content-Type",
        "Authorization",
        "Accept",
        "Mcp-Session-Id",
        "MCP-Protocol-Version",
        "Last-Event-ID",
      ],
      exposeHeaders: ["Mcp-Session-Id"],
    }),
  );

  if (ephemeralImages) {
    app.route("/", createEphemeralImageRoutes(ephemeralImages));
  }

  if (inboundOAuth.enabled) {
    app.route("/", inboundOAuth.createRoutes());
  }

  if (nodeRegistry.enabled) {
    app.route("/", nodeRegistry.createRoutes());
    nodeRegistry.startHealthProbes();
  }

  if (externalIdp.enabled) {
    app.route(
      "/",
      externalIdp.createRoutes({
        onAuthenticated: (c, user) => {
          fleetUi.issueSession(c, user);
        },
        onError: (c, msg, status) =>
          fleetUi.renderLoginError(c, msg, (status as 400 | 401 | 403 | 502) || 403),
      }),
    );
  }

  if (fleetUi.enabled) {
    app.route("/", fleetUi.createRoutes());
  }

  let cachedAgentBundle: string | null = null;
  const resolveAgentBundlePath = (): string | null => {
    const candidates = [
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../agent-bundle.js"),
      path.resolve(process.cwd(), "dist/agent-bundle.js"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  };

  app.get("/agent.js", (c) => {
    if (cachedAgentBundle === null) {
      const bundlePath = resolveAgentBundlePath();
      if (!bundlePath) {
        return c.text(
          'Agent bundle not found. Run "npm run build:agent" to generate dist/agent-bundle.js.',
          404,
        );
      }
      cachedAgentBundle = fs.readFileSync(bundlePath, "utf8");
    }
    return c.body(cachedAgentBundle, 200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Content-Disposition": 'inline; filename="agent.js"',
      "Cache-Control": "no-cache",
    });
  });

  app.get("/health", (c) =>
    c.json({
      ok: true,
      transport: "streamable-http",
      node: process.version,
      uptime_ms: Date.now() - startedAt,
      activeSessions: sessions.size,
      shellEnv: { ...shellEnvStatus },
      shell: shellRuntime.getStats(),
      jsRepl: jsRepl.getStats(),
      oauthServerEnabled: inboundOAuth.enabled,
      hub: nodeRegistry.enabled ? nodeRegistry.getSummary() : { enabled: false },
      upstreamMcp: upstreamMcp.status(),
    }),
  );

  app.get("/oauth/callback", async (c) => {
    const prefs = prefsOf(c);
    const failed = (reason: string) =>
      c.html(renderMessagePage({ ...prefs, kind: "callback_failed", reason }), 400);

    const error = c.req.query("error");
    if (error) {
      return failed(c.req.query("error_description") || error);
    }
    const code = c.req.query("code");
    const state = c.req.query("state");
    if (!code || !state) {
      return failed("Missing OAuth code or state parameter");
    }
    try {
      const { serverName } = await upstreamMcp.handleOAuthCallback(code, state);
      return c.html(renderMessagePage({ ...prefs, kind: "callback_ok", name: serverName }));
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    }
  });

  app.all("/mcp", async (c) => {
    const caller = authenticateBearer(c.req.header("authorization"), {
      recordUsage: c.req.method === "POST",
    });
    if (!caller) {
      if (inboundOAuth.enabled) {
        c.header("WWW-Authenticate", inboundOAuth.getWwwAuthenticateHeader(c));
      }
      return c.text("Unauthorized", 401);
    }
    const authInfo: AuthInfo = {
      token: "",
      clientId: caller.client_id ?? caller.auth_type,
      scopes: [],
      extra: { caller },
    };

    const sessionId = c.req.header("mcp-session-id");

    if (c.req.method === "POST") {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: Invalid JSON" },
          },
          400,
        );
      }

      if (sessionId) {
        if (!isValidSessionId(sessionId)) {
          return c.json(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32000, message: "Bad Request: Invalid session ID" },
            },
            400,
          );
        }
        const entry =
          sessions.get(sessionId) ??
          (await rehydrateSession(sessionId, c.req.header("mcp-protocol-version")));
        touchSession(sessionId, entry);
        return entry.transport.handleRequest(c.req.raw, { parsedBody: body, authInfo });
      }

      if (!isInitializeRequest(body)) {
        return c.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "Bad Request: No valid session ID provided" },
          },
          400,
        );
      }

      const mcpServer = makeMcpServer();
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          touchSession(id, { transport, server: mcpServer });
        },
        onsessionclosed: (id) => {
          sessions.delete(id);
        },
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          sessions.delete(transport.sessionId);
        }
      };

      await mcpServer.connect(transport);
      return transport.handleRequest(c.req.raw, { parsedBody: body, authInfo });
    }

    if (c.req.method === "GET" || c.req.method === "DELETE") {
      if (!sessionId || !isValidSessionId(sessionId)) {
        return c.text("Missing or invalid Mcp-Session-Id header", 400);
      }
      const existing = sessions.get(sessionId);
      if (!existing) {
        if (c.req.method === "DELETE") {
          return c.body(null, 204);
        }
        const entry = await rehydrateSession(sessionId, c.req.header("mcp-protocol-version"));
        return entry.transport.handleRequest(c.req.raw, { authInfo });
      }
      touchSession(sessionId, existing);
      return existing.transport.handleRequest(c.req.raw, { authInfo });
    }

    return c.text("Method Not Allowed", 405, { Allow: "GET, POST, DELETE, OPTIONS" });
  });

  const httpServer = serve(
    {
      fetch: app.fetch,
      hostname: config.host,
      port: config.port,
    },
    (info) => {
      console.log(
        `[host-repl-mcp] listening on http://${info.address}:${info.port}/mcp (Streamable HTTP)`,
      );
      if (fleetUi.enabled) {
        const origin =
          inboundOAuth.getPublicUrl() ||
          `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${info.port}`;
        console.log(`[host-repl-mcp] Dashboard: ${origin}/`);
      }
    },
  );

  httpServer.on("upgrade", (_req, socket) => {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });

  if (nodeRegistry.enabled && nodeRegistry.configPath) {
    process.on("SIGHUP", () => {
      try {
        const res = nodeRegistry.reload();
        console.log(`[host-repl-mcp] SIGHUP nodes reload: ${JSON.stringify(res)}`);
      } catch (err) {
        console.error(
          `[host-repl-mcp] SIGHUP nodes reload failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  const shutdown = (sig: string) => {
    console.log(`[host-repl-mcp] shutting down (${sig})...`);
    for (const { transport } of sessions.values()) {
      transport.close().catch(() => {});
    }
    sessions.clear();
    ephemeralImages?.clear();
    bgWakeManager.cleanupAll();
    shellRuntime.cleanupAll();
    void nodeRegistry.cleanupAll();
    upstreamMcp.closeAll().catch(() => {});
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
