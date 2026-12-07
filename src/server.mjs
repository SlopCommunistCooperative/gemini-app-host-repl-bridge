import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { runAgentClient } from "./agent.mjs";
import { AuditLogger } from "./audit.mjs";
import { JsReplRuntime } from "./js-repl.mjs";
import { McpRouter } from "./mcp-protocol.mjs";
import { NodeRegistry } from "./node-registry.mjs";
import { OAuthProvider } from "./oauth.mjs";
import { hydrateProcessEnvFromUserShell } from "./shell-env.mjs";
import { ShellRuntime } from "./shell-runtime.mjs";
import { FleetDashboardUI } from "./ui.mjs";

const HOST = process.env.HOST_REPL_HOST || "127.0.0.1";
const PORT = Number(process.env.HOST_REPL_PORT || 18766);
const HOME = os.homedir();
const STATE_DIR = process.env.HOST_REPL_DIR || path.join(HOME, ".local", "share", "host-repl-mcp");
const TOKEN_PATH = path.join(STATE_DIR, "token");
const AUDIT_ENABLED = process.env.HOST_REPL_AUDIT !== "0";
const STDIO_MODE = process.argv.includes("--stdio");
const CONNECT_ARG_IDX = process.argv.indexOf("--connect");
const HUB_URL =
  (CONNECT_ARG_IDX !== -1 ? process.argv[CONNECT_ARG_IDX + 1] : null) ||
  process.env.HOST_REPL_HUB_URL ||
  null;
const AGENT_MODE = Boolean(HUB_URL);

const startedAt = Date.now();
let shellEnvStatus = {
  loaded: false,
  skipped: false,
  shell: process.env.HOST_REPL_SHELL || process.env.SHELL || "/bin/zsh",
  duration_ms: 0,
  var_count: 0,
  error: null,
};
const shellEnvReady = hydrateProcessEnvFromUserShell().then((status) => {
  shellEnvStatus = status;
  if (!status.loaded && !status.skipped && status.error) {
    console.error(`[host-repl-mcp] Failed to inherit user shell env (${status.shell}): ${status.error}`);
  }
  return status;
});

const shellRuntime = new ShellRuntime({
  isShellEnvLoaded: () => shellEnvStatus.loaded,
});
const jsRepl = new JsReplRuntime();
const auditLogger = new AuditLogger(STATE_DIR, AUDIT_ENABLED);
const nodeRegistry =
  STDIO_MODE || AGENT_MODE
    ? null
    : new NodeRegistry({
        auditLogger,
        localDefaultShell: shellRuntime.getStats().default_shell,
      });

const router = new McpRouter({
  shellRuntime,
  jsRepl,
  auditLogger,
  startedAt,
  port: STDIO_MODE || AGENT_MODE ? null : PORT,
  shellEnvReady,
  getShellEnvStatus: () => ({ ...shellEnvStatus }),
  nodeRegistry,
});

// Direct stdio mode (useful for CLI clients like Antigravity CLI, Codex CLI, Claude Code)
if (AGENT_MODE) {
  runAgentClient({
    hubUrl: HUB_URL,
    nodeToken: process.env.HOST_REPL_NODE_TOKEN || "",
    nodeId: process.env.HOST_REPL_NODE_ID || null,
    router,
    shellRuntime,
  }).catch((err) => {
    console.error(`[host-repl-agent] fatal: ${err?.message || err}`);
    process.exit(1);
  });
} else if (STDIO_MODE) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: Invalid JSON" },
        }) + "\n"
      );
      return;
    }
    const resp = await router.handleMessage(msg);
    if (resp !== null) {
      process.stdout.write(JSON.stringify(resp) + "\n");
    }
  });
  rl.on("close", () => {
    nodeRegistry?.cleanupAll();
    nodeRegistry?.cleanupAll();
    shellRuntime.cleanupAll();
    process.exit(0);
  });
} else {
  const oauthProvider = new OAuthProvider({
    stateDir: STATE_DIR,
    auditLogger,
    publicUrl: process.env.HOST_REPL_PUBLIC_URL || null,
    defaultOrigin: `http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`,
  });

  let staticTokenRaw = null;
  let expectedStaticAuthBuf = null;
  if (fs.existsSync(TOKEN_PATH)) {
    const token = fs.readFileSync(TOKEN_PATH, "utf8").trim();
    if (token) {
      staticTokenRaw = token;
      expectedStaticAuthBuf = Buffer.from(`Bearer ${token}`, "utf8");
    }
  }

  if (!expectedStaticAuthBuf && !oauthProvider.enabled) {
    console.error(`[host-repl-mcp] Token file not found: ${TOKEN_PATH}`);
    console.error("Run scripts/install.sh, create a 0600 token file, or set HOST_REPL_OAUTH_ENABLED=1.");
    process.exit(1);
  }

  const sessions = new Map();
  const deletedSessions = new Set();
  const allSseClients = new Set();

  function isStaticTokenAuthorized(req) {
    if (!expectedStaticAuthBuf) return false;
    const auth = req.headers["authorization"] || "";
    const actualBuf = Buffer.from(auth, "utf8");
    if (actualBuf.length !== expectedStaticAuthBuf.length) return false;
    return crypto.timingSafeEqual(actualBuf, expectedStaticAuthBuf);
  }

  function isAuthorized(req) {
    return isStaticTokenAuthorized(req) || oauthProvider.validateAccessToken(req);
  }

  const fleetUi = new FleetDashboardUI({
    oauthProvider,
    nodeRegistry,
    auditLogger,
    staticToken: staticTokenRaw,
    startedAt,
    isAuthorized,
    getStats: () => ({
      activeSessions: sessions.size,
      activeSseStreams: allSseClients.size,
      shell: shellRuntime.getStats(),
      jsRepl: jsRepl.getStats(),
    }),
  });

  function setCorsHeaders(res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID"
    );
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
  }

  function handleGetMcp(req, res) {
    const accept = (req.headers["accept"] || "").toLowerCase();
    if (accept && !accept.includes("text/event-stream") && !accept.includes("*/*")) {
      res.writeHead(406, { "Content-Type": "text/plain" });
      res.end("Not Acceptable: text/event-stream required");
      return;
    }

    const sessionId = req.headers["mcp-session-id"];
    if (sessionId && deletedSessions.has(sessionId)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Session not found");
      return;
    }

    const headers = {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    };
    if (sessionId) {
      headers["Mcp-Session-Id"] = sessionId;
      if (!sessions.has(sessionId)) {
        sessions.set(sessionId, { createdAt: Date.now(), sseClients: new Set() });
      }
      sessions.get(sessionId).sseClients.add(res);
    }

    res.writeHead(200, headers);
    res.write(": connected\n\n");
    allSseClients.add(res);

    const keepalive = setInterval(() => {
      if (res.writableEnded) {
        clearInterval(keepalive);
        return;
      }
      try {
        res.write(": keepalive\n\n");
      } catch {
        clearInterval(keepalive);
      }
    }, 25_000);

    req.on("close", () => {
      clearInterval(keepalive);
      allSseClients.delete(res);
      if (sessionId && sessions.has(sessionId)) {
        sessions.get(sessionId).sseClients.delete(res);
      }
    });
  }

  function handleDeleteMcp(req, res) {
    const sessionId = req.headers["mcp-session-id"];
    if (sessionId) {
      const sess = sessions.get(sessionId);
      if (sess) {
        for (const clientRes of sess.sseClients) {
          allSseClients.delete(clientRes);
          if (!clientRes.writableEnded) clientRes.end();
        }
        sessions.delete(sessionId);
      }
      deletedSessions.add(sessionId);
      if (deletedSessions.size > 200) {
        const first = deletedSessions.values().next().value;
        deletedSessions.delete(first);
      }
    }
    res.writeHead(204);
    res.end();
  }

  async function handlePostMcp(req, res) {
    const incomingSessionId = req.headers["mcp-session-id"];
    if (incomingSessionId && deletedSessions.has(incomingSessionId)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Session not found" },
        })
      );
      return;
    }

    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 10 * 1024 * 1024) {
        res.writeHead(413, { "Content-Type": "text/plain" });
        res.end("Payload Too Large");
        return;
      }
    }

    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: Invalid JSON" },
        })
      );
      return;
    }

    const isBatch = Array.isArray(parsed);
    const messages = isBatch ? parsed : [parsed];
    const hasInitialize = messages.some((m) => m && m.method === "initialize");

    let sessionId = incomingSessionId;
    if (hasInitialize) {
      sessionId = crypto.randomUUID();
      sessions.set(sessionId, { createdAt: Date.now(), sseClients: new Set() });
    } else if (sessionId && !sessions.has(sessionId)) {
      sessions.set(sessionId, { createdAt: Date.now(), sseClients: new Set() });
    }

    const responses = [];
    for (const msg of messages) {
      const resp = await router.handleMessage(msg);
      if (resp !== null) {
        responses.push(resp);
      }
    }

    const headers = { "Cache-Control": "no-cache" };
    if (sessionId) {
      headers["Mcp-Session-Id"] = sessionId;
    }

    if (responses.length === 0) {
      res.writeHead(202, headers);
      res.end();
      return;
    }

    const accept = (req.headers["accept"] || "").toLowerCase();
    const wantsOnlySse = accept.includes("text/event-stream") && !accept.includes("application/json");

    if (wantsOnlySse) {
      headers["Content-Type"] = "text/event-stream; charset=utf-8";
      res.writeHead(200, headers);
      for (const r of responses) {
        res.write(`event: message\ndata: ${JSON.stringify(r)}\n\n`);
      }
      res.end();
      return;
    }

    headers["Content-Type"] = "application/json";
    res.writeHead(200, headers);
    res.end(JSON.stringify(isBatch ? responses : responses[0]));
  }

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(res);

    const url = new URL(req.url || "/", `http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`);
    const pathname = url.pathname;

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          transport: "streamable-http",
          node: process.version,
          uptime_ms: Date.now() - startedAt,
          activeSessions: sessions.size,
          activeSseStreams: allSseClients.size,
          oauth: oauthProvider.getStats(),
          hub: nodeRegistry ? nodeRegistry.getSummary() : { enabled: false },
          shellEnv: { ...shellEnvStatus },
          shell: shellRuntime.getStats(),
          jsRepl: jsRepl.getStats(),
        })
      );
      return;
    }

    if (await oauthProvider.handleRequest(req, res, url)) {
      return;
    }

    if (nodeRegistry && (await nodeRegistry.handleHttpRequest(req, res, url))) {
      return;
    }

    if (await fleetUi.handleRequest(req, res, url)) {
      return;
    }

    if (pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }

    if (!isAuthorized(req)) {
      const headers = { "Content-Type": "text/plain" };
      if (oauthProvider.enabled) {
        headers["WWW-Authenticate"] = oauthProvider.getWwwAuthenticateHeader(req);
      }
      res.writeHead(401, headers);
      res.end("Unauthorized");
      return;
    }

    if (req.method === "POST") {
      await handlePostMcp(req, res);
      return;
    }
    if (req.method === "GET") {
      handleGetMcp(req, res);
      return;
    }
    if (req.method === "DELETE") {
      handleDeleteMcp(req, res);
      return;
    }

    res.writeHead(405, { Allow: "GET, POST, DELETE, OPTIONS" });
    res.end("Method Not Allowed");
  });

  function shutdown(sig) {
    console.log(`[host-repl-mcp] shutting down (${sig})...`);
    for (const clientRes of allSseClients) {
      if (!clientRes.writableEnded) clientRes.end();
    }
    allSseClients.clear();
    shellRuntime.cleanupAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  if (process.platform !== "win32") {
    process.on("SIGHUP", () => {
      if (!nodeRegistry?.enabled) return;
      try {
        const res = nodeRegistry.reload();
        console.log(`[host-repl-mcp] hot-reloaded nodes config (total=${res.total_nodes}, added=[${res.added.join(",")}], removed=[${res.removed.join(",")}], online_agents=${res.online_agents})`);
      } catch (err) {
        console.error(`[host-repl-mcp] failed to reload nodes config (keeping previous config): ${err?.message || err}`);
      }
    });
  }

  server.listen(PORT, HOST, () => {
    console.log(`[host-repl-mcp] listening on http://${HOST}:${PORT}/mcp (Streamable HTTP)`);
    if (oauthProvider.enabled) {
      const origin = oauthProvider.configuredPublicUrl || `http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`;
      console.log(`[host-repl-mcp] OAuth 2.1 enabled: ${origin}/.well-known/oauth-protected-resource`);
    }
    if (nodeRegistry?.enabled) {
      nodeRegistry.startHealthProbes();
      const s = nodeRegistry.getSummary();
      console.log(`[host-repl-mcp] Hub mode enabled: ${s.total_nodes} configured node(s), default='${s.default_node}'`);
    }
    if (fleetUi.enabled) {
      const origin = oauthProvider.configuredPublicUrl || `http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`;
      console.log(`[host-repl-mcp] Fleet Dashboard UI enabled: ${origin}/`);
    }
  });
}
