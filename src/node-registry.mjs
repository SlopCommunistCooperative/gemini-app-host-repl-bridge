import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import { spawn } from "node:child_process";

const MAX_AGENT_BODY_BYTES = 10 * 1024 * 1024;
const AGENT_HEARTBEAT_MS = 20_000;
const DEFAULT_DISPATCH_TIMEOUT_MS = 60_000;
const SSH_MAX_OUTPUT_BYTES = 65_536;
const DEFAULT_PROBE_INTERVAL_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;

function parseSshHost(target) {
  const raw = String(target || "").trim();
  const atIdx = raw.lastIndexOf("@");
  const hostPart = atIdx >= 0 ? raw.slice(atIdx + 1) : raw;
  if (hostPart.startsWith("[") && hostPart.endsWith("]")) {
    return hostPart.slice(1, -1);
  }
  return hostPart;
}

export function probeSshBanner(target, port = 22, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
  const host = parseSshHost(target);
  if (!host) {
    return Promise.resolve({ online: false, latencyMs: null, error: "Invalid SSH target" });
  }
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    let buf = "";

    const finish = (online, error = null) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve({
        online,
        latencyMs: Date.now() - startedAt,
        error,
      });
    };

    const socket = net.createConnection({ host, port: Number(port) || 22 });
    socket.setTimeout(timeoutMs);

    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes("SSH-")) {
        finish(true, null);
      } else if (buf.length > 256) {
        finish(false, "Invalid SSH banner");
      }
    });

    socket.on("timeout", () => finish(false, "Timeout"));
    socket.on("error", (err) => finish(false, err?.code || err?.message || "Connection error"));
    socket.on("end", () => finish(false, "Closed before SSH banner"));
    socket.on("close", () => finish(false, "Closed before SSH banner"));
  });
}

async function probeHttpEndpoint(baseUrl, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
  const startedAt = Date.now();
  try {
    const healthUrl = String(baseUrl || "").replace(/\/+$/, "") + "/health";
    const res = await fetch(healthUrl, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - startedAt;
    if (res.status < 500) {
      return { online: true, latencyMs, error: null };
    }
    return { online: false, latencyMs, error: `HTTP ${res.status}` };
  } catch (err) {
    return {
      online: false,
      latencyMs: Date.now() - startedAt,
      error: err?.name === "TimeoutError" ? "Timeout" : err?.cause?.code || err?.message || "Unreachable",
    };
  }
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function readBody(req, maxBytes = MAX_AGENT_BODY_BYTES) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxBytes) {
      const err = new Error("Payload Too Large");
      err.statusCode = 413;
      throw err;
    }
  }
  return body;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function shellQuotePosix(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function appendLimited(chunks, totalBytes, chunk, maxBytes) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (totalBytes >= maxBytes) return { totalBytes, truncated: true };
  const remaining = maxBytes - totalBytes;
  if (buf.length <= remaining) {
    chunks.push(buf);
    return { totalBytes: totalBytes + buf.length, truncated: false };
  }
  chunks.push(buf.subarray(0, remaining));
  return { totalBytes: maxBytes, truncated: true };
}

export class NodeRegistry {
  constructor({ configPath, env = process.env, auditLogger, localDefaultShell = null } = {}) {
    this.auditLogger = auditLogger;
    this.localDefaultShell =
      localDefaultShell ||
      env.HOST_REPL_SHELL ||
      env.SHELL ||
      (process.platform === "win32" ? "powershell.exe" : "/bin/sh");
    this.enabled = false;
    this.defaultNodeId = "local";
    this.localNodeId = "local";

    this.nodes = new Map();
    this.agentConnections = new Map();
    this.probeStatus = new Map();
    this.probeTimer = null;
    const rawInterval = Number(env.HOST_REPL_PROBE_INTERVAL_MS);
    this.probeIntervalMs = Number.isFinite(rawInterval) && rawInterval >= 0 ? rawInterval : DEFAULT_PROBE_INTERVAL_MS;
    const rawTimeout = Number(env.HOST_REPL_PROBE_TIMEOUT_MS);
    this.probeTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_PROBE_TIMEOUT_MS;
    this.lastAgentInfo = new Map();
    this.pendingAgentCalls = new Map();
    this.httpSessions = new Map();
    this.sshSessions = new Map();

    const resolvedConfigPath = configPath || env.HOST_REPL_NODES_CONFIG || null;
    this.configPath = resolvedConfigPath;
    const explicitHub = env.HOST_REPL_HUB_MODE === "1" || env.HOST_REPL_HUB_MODE === "true";

    if (resolvedConfigPath) {
      this._loadConfigFile(resolvedConfigPath);
      this.enabled = true;
    } else if (explicitHub) {
      this._initLocalNode({
        id: env.HOST_REPL_LOCAL_NODE_ID || "local",
        description: env.HOST_REPL_LOCAL_NODE_DESC || `Local host (${os.hostname()})`,
        tags: ["local", process.platform],
      });
      this.defaultNodeId = this.localNodeId;
      this.enabled = true;
    }
  }

  _initLocalNode(cfg = {}) {
    const id = String(cfg.id || "local").trim();
    this.localNodeId = id;
    this.nodes.set(id, {
      id,
      type: "local",
      description: cfg.description || `Local host (${os.hostname()})`,
      tags: Array.isArray(cfg.tags) ? cfg.tags : ["local", process.platform],
      enabled: cfg.enabled !== false,
    });
  }

  _parseConfigFile(configPath) {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);

    const nextNodes = new Map();
    let nextLocalNodeId = null;

    if (parsed.local_node !== false) {
      const cfg = typeof parsed.local_node === "object" ? parsed.local_node : {};
      const id = String(cfg.id || "local").trim();
      nextLocalNodeId = id;
      nextNodes.set(id, {
        id,
        type: "local",
        description: cfg.description || `Local host (${os.hostname()})`,
        tags: Array.isArray(cfg.tags) ? cfg.tags : ["local", process.platform],
        enabled: cfg.enabled !== false,
      });
    }

    for (const entry of parsed.nodes || []) {
      if (!entry || !entry.id || !entry.type) {
        throw new Error(`Invalid node entry in ${configPath}: 'id' and 'type' are required`);
      }
      const id = String(entry.id).trim();
      if (!["agent", "http", "ssh"].includes(entry.type)) {
        throw new Error(`Unsupported node type '${entry.type}' for node '${id}'`);
      }
      if (entry.type === "agent" && !entry.token) {
        throw new Error(`Agent node '${id}' requires a 'token'`);
      }
      if (entry.type === "http" && !entry.url) {
        throw new Error(`HTTP node '${id}' requires a 'url'`);
      }
      if (entry.type === "ssh" && !entry.target) {
        throw new Error(`SSH node '${id}' requires a 'target' (e.g. user@host)`);
      }
      nextNodes.set(id, {
        ...entry,
        id,
        description: entry.description || "",
        tags: Array.isArray(entry.tags) ? entry.tags : [],
      });
    }

    let nextDefaultNodeId = null;
    if (parsed.default_node) {
      if (!nextNodes.has(parsed.default_node)) {
        throw new Error(`default_node '${parsed.default_node}' is not defined in ${configPath}`);
      }
      nextDefaultNodeId = parsed.default_node;
    } else if (nextLocalNodeId) {
      nextDefaultNodeId = nextLocalNodeId;
    } else {
      const first = nextNodes.keys().next().value;
      nextDefaultNodeId = first || null;
    }

    return {
      nodes: nextNodes,
      localNodeId: nextLocalNodeId,
      defaultNodeId: nextDefaultNodeId,
    };
  }

  _loadConfigFile(configPath) {
    const parsed = this._parseConfigFile(configPath);
    this.nodes = parsed.nodes;
    this.localNodeId = parsed.localNodeId;
    this.defaultNodeId = parsed.defaultNodeId;
  }

  reload() {
    if (!this.configPath) {
      return { ok: false, error: "No nodes config file configured for reload." };
    }
    const prevNodes = this.nodes;
    const next = this._parseConfigFile(this.configPath);

    const added = [];
    const removed = [];
    for (const id of next.nodes.keys()) {
      if (!prevNodes.has(id)) added.push(id);
    }
    for (const id of prevNodes.keys()) {
      if (!next.nodes.has(id)) removed.push(id);
    }

    this.nodes = next.nodes;
    this.localNodeId = next.localNodeId;
    this.defaultNodeId = next.defaultNodeId;

    // Disconnect only agents that were removed or had their token rotated
    for (const [id, conn] of this.agentConnections.entries()) {
      const nextCfg = this.nodes.get(id);
      const prevCfg = prevNodes.get(id);
      const tokenChanged =
        !nextCfg ||
        nextCfg.type !== "agent" ||
        !prevCfg ||
        !timingSafeEqualStr(prevCfg.token, nextCfg.token);
      if (tokenChanged) {
        clearInterval(conn.heartbeat);
        if (!conn.res.writableEnded) {
          try {
            conn.res.end();
          } catch {
            // ignore
          }
        }
        this.agentConnections.delete(id);
        this.lastAgentInfo.delete(id);
      }
    }

    for (const id of removed) {
      this.lastAgentInfo.delete(id);
      this.probeStatus.delete(id);
    }
    if (this.probeTimer) {
      void this.probeAllRemoteNodes();
    }

    this.auditLogger?.write({
      event: "nodes_reloaded",
      total_nodes: this.nodes.size,
      added,
      removed,
      online_agents: this.agentConnections.size,
    });

    return {
      ok: true,
      total_nodes: this.nodes.size,
      default_node: this.defaultNodeId,
      added,
      removed,
      online_agents: this.agentConnections.size,
    };
  }
  resolveNodeId(requestedNode) {
    const target = requestedNode ? String(requestedNode).trim() : this.defaultNodeId;
    if (!target) {
      throw new Error("No target node specified and no default_node configured.");
    }
    if (!this.nodes.has(target)) {
      const available = Array.from(this.nodes.keys()).join(", ");
      throw new Error(`Unknown node '${target}'. Available nodes: ${available || "(none)"}`);
    }
    return target;
  }

  isLocalNode(nodeId) {
    return Boolean(this.localNodeId && nodeId === this.localNodeId);
  }

  listNodes() {
    const list = [];
    for (const [id, cfg] of this.nodes.entries()) {
      if (cfg.type === "local") {
        list.push({
          id,
          type: "local",
          online: true,
          is_default: id === this.defaultNodeId,
          description: cfg.description,
          tags: cfg.tags,
          platform: process.platform,
          arch: process.arch,
          hostname: os.hostname(),
          node_version: process.version,
          default_shell: this.localDefaultShell,
          capabilities: ["shell_exec", "shell_bg", "js_eval", "host_status"],
        });
      } else if (cfg.type === "agent") {
        const conn = this.agentConnections.get(id);
        const info = conn?.info || this.lastAgentInfo.get(id) || null;
        const caps =
          Array.isArray(info?.capabilities) && info.capabilities.length > 0
            ? info.capabilities
            : Array.isArray(cfg.capabilities) && cfg.capabilities.length > 0
              ? cfg.capabilities
              : ["shell_exec", "shell_bg", "js_eval", "host_status"];
        list.push({
          id,
          type: "agent",
          online: Boolean(conn),
          is_default: id === this.defaultNodeId,
          description: cfg.description,
          tags: cfg.tags,
          platform: info?.platform || null,
          arch: info?.arch || null,
          hostname: info?.hostname || null,
          node_version: info?.node_version || null,
          default_shell: info?.default_shell || null,
          connected_at: conn ? new Date(conn.connectedAt).toISOString() : null,
          capabilities: caps,
        });
      } else if (cfg.type === "http") {
        const probe = this.probeStatus.get(id);
        list.push({
          id,
          type: "http",
          online: probe ? probe.online : true,
          is_default: id === this.defaultNodeId,
          description: cfg.description,
          tags: cfg.tags,
          url: cfg.url,
          last_checked_at: probe?.checkedAt || null,
          latency_ms: probe?.online ? probe.latencyMs : null,
          probe_error: probe && !probe.online ? probe.error : null,
          capabilities: ["shell_exec", "shell_bg", "js_eval", "host_status"],
        });
      } else if (cfg.type === "ssh") {
        const probe = this.probeStatus.get(id);
        list.push({
          id,
          type: "ssh",
          online: probe ? probe.online : true,
          is_default: id === this.defaultNodeId,
          description: cfg.description,
          tags: cfg.tags,
          target: cfg.target,
          port: cfg.port || 22,
          last_checked_at: probe?.checkedAt || null,
          latency_ms: probe?.online ? probe.latencyMs : null,
          probe_error: probe && !probe.online ? probe.error : null,
          capabilities: ["shell_exec", "shell_session_reset", "host_status"],
        });
      }
    }
    return {
      default_node: this.defaultNodeId,
      total: list.length,
      online_count: list.filter((n) => n.online).length,
      nodes: list,
    };
  }

  getSummary() {
    const info = this.listNodes();
    return {
      enabled: this.enabled,
      default_node: info.default_node,
      total_nodes: info.total,
      online_nodes: info.online_count,
      connected_agents: Array.from(this.agentConnections.keys()),
    };
  }

  _authenticateAgent(req) {
    const auth = req.headers["authorization"] || "";
    if (!auth.startsWith("Bearer ")) return null;
    const token = auth.slice(7).trim();
    if (!token) return null;

    const requestedId = req.headers["x-node-id"] ? String(req.headers["x-node-id"]).trim() : null;
    if (requestedId) {
      const cfg = this.nodes.get(requestedId);
      if (cfg && cfg.type === "agent" && timingSafeEqualStr(token, cfg.token)) {
        return cfg;
      }
      return null;
    }

    for (const cfg of this.nodes.values()) {
      if (cfg.type === "agent" && timingSafeEqualStr(token, cfg.token)) {
        return cfg;
      }
    }
    return null;
  }

  async handleHttpRequest(req, res, url) {
    if (!this.enabled) return false;
    const pathname = url.pathname;

    if (pathname === "/agent/stream" && req.method === "GET") {
      this._handleAgentStream(req, res);
      return true;
    }
    if (pathname === "/agent/result" && req.method === "POST") {
      await this._handleAgentResult(req, res);
      return true;
    }
    return false;
  }

  _handleAgentStream(req, res) {
    const cfg = this._authenticateAgent(req);
    if (!cfg) {
      res.writeHead(401, { "Content-Type": "text/plain" });
      res.end("Unauthorized agent");
      return;
    }

    let info = {};
    const rawInfo = req.headers["x-node-info"];
    if (rawInfo) {
      try {
        info = JSON.parse(Buffer.from(String(rawInfo), "base64").toString("utf8"));
      } catch {
        // ignore
      }
    }

    const prev = this.agentConnections.get(cfg.id);
    if (prev) {
      clearInterval(prev.heartbeat);
      if (!prev.res.writableEnded) {
        try {
          prev.res.end();
        } catch {
          // ignore
        }
      }
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ node_id: cfg.id })}\n\n`);

    const heartbeat = setInterval(() => {
      if (res.writableEnded) {
        clearInterval(heartbeat);
        return;
      }
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(heartbeat);
      }
    }, AGENT_HEARTBEAT_MS);

    const conn = { res, heartbeat, info, connectedAt: Date.now() };
    this.agentConnections.set(cfg.id, conn);
    if (info && Object.keys(info).length > 0) {
      this.lastAgentInfo.set(cfg.id, info);
    }

    this.auditLogger?.write({
      event: "agent_connected",
      node: cfg.id,
      platform: info.platform || null,
      hostname: info.hostname || null,
    });

    req.on("close", () => {
      clearInterval(heartbeat);
      if (this.agentConnections.get(cfg.id) === conn) {
        this.agentConnections.delete(cfg.id);
        this.auditLogger?.write({ event: "agent_disconnected", node: cfg.id });
        for (const [reqId, pending] of this.pendingAgentCalls.entries()) {
          if (pending.nodeId === cfg.id) {
            clearTimeout(pending.timer);
            this.pendingAgentCalls.delete(reqId);
            pending.reject(new Error(`Agent node '${cfg.id}' disconnected while executing tool`));
          }
        }
      }
    });
  }

  async _handleAgentResult(req, res) {
    const cfg = this._authenticateAgent(req);
    if (!cfg) {
      res.writeHead(401, { "Content-Type": "text/plain" });
      res.end("Unauthorized agent");
      return;
    }

    let payload;
    try {
      const raw = await readBody(req);
      payload = JSON.parse(raw);
    } catch (err) {
      sendJson(res, err.statusCode || 400, { ok: false, error: "Invalid JSON body" });
      return;
    }

    const pending = this.pendingAgentCalls.get(payload.req_id);
    if (!pending || pending.nodeId !== cfg.id) {
      sendJson(res, 404, { ok: false, error: "Unknown or expired req_id" });
      return;
    }

    clearTimeout(pending.timer);
    this.pendingAgentCalls.delete(payload.req_id);
    pending.resolve(payload);
    sendJson(res, 200, { ok: true });
  }

  async dispatch(nodeId, toolName, args = {}) {
    const cfg = this.nodes.get(nodeId);
    if (!cfg) {
      throw new Error(`Unknown node: ${nodeId}`);
    }
    if (cfg.type === "agent") {
      return this._dispatchAgent(cfg, toolName, args);
    }
    if (cfg.type === "http") {
      return this._dispatchHttp(cfg, toolName, args);
    }
    if (cfg.type === "ssh") {
      return this._dispatchSsh(cfg, toolName, args);
    }
    throw new Error(`Cannot dispatch remotely to node type: ${cfg.type}`);
  }

  _dispatchAgent(cfg, toolName, args) {
    const conn = this.agentConnections.get(cfg.id);
    if (!conn || conn.res.writableEnded) {
      throw new Error(`Agent node '${cfg.id}' is currently offline.`);
    }

    const reqId = `req_${crypto.randomBytes(8).toString("hex")}`;
    const timeoutMs = Math.max(
      DEFAULT_DISPATCH_TIMEOUT_MS,
      (Number(args?.timeout_ms) || 30_000) + 15_000
    );

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAgentCalls.delete(reqId);
        reject(new Error(`Timed out waiting for agent node '${cfg.id}' (${timeoutMs}ms)`));
      }, timeoutMs);

      this.pendingAgentCalls.set(reqId, {
        nodeId: cfg.id,
        timer,
        resolve: (payload) => {
          if (payload.error) {
            resolve({
              isError: true,
              content: [{ type: "text", text: JSON.stringify({ ok: false, node: cfg.id, error: payload.error }, null, 2) }],
            });
            return;
          }
          resolve(payload.mcpResult);
        },
        reject,
      });

      try {
        conn.res.write(
          `event: call\ndata: ${JSON.stringify({ req_id: reqId, tool: toolName, args })}\n\n`
        );
      } catch (err) {
        clearTimeout(timer);
        this.pendingAgentCalls.delete(reqId);
        reject(new Error(`Failed to send call to agent node '${cfg.id}': ${err.message}`));
      }
    });
  }

  async _dispatchHttp(cfg, toolName, args) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (cfg.token) {
      headers["Authorization"] = `Bearer ${cfg.token}`;
    }

    let sess = this.httpSessions.get(cfg.id);
    if (!sess) {
      const initRes = await fetch(cfg.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "host-repl-hub", version: "1.0.0" },
          },
        }),
      });
      if (!initRes.ok) {
        throw new Error(`HTTP node '${cfg.id}' initialize failed: HTTP ${initRes.status}`);
      }
      sess = { sessionId: initRes.headers.get("mcp-session-id") || null };
      this.httpSessions.set(cfg.id, sess);
    }

    const callHeaders = { ...headers };
    if (sess.sessionId) {
      callHeaders["Mcp-Session-Id"] = sess.sessionId;
    }

    const res = await fetch(cfg.url, {
      method: "POST",
      headers: callHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    });

    if (res.status === 404 && sess.sessionId) {
      this.httpSessions.delete(cfg.id);
      return this._dispatchHttp(cfg, toolName, args);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`HTTP node '${cfg.id}' returned HTTP ${res.status}: ${errText.trim()}`);
    }

    const json = await res.json();
    if (json.error) {
      throw new Error(`HTTP node '${cfg.id}' RPC error: ${json.error.message || JSON.stringify(json.error)}`);
    }
    return json.result;
  }

  _buildSshBaseArgs(cfg) {
    const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
    if (cfg.port) {
      args.push("-p", String(cfg.port));
    }
    if (cfg.identity_file) {
      args.push("-i", cfg.identity_file);
    }
    if (cfg.strict_host_key_checking === false) {
      args.push("-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR");
    }
    if (Array.isArray(cfg.ssh_options)) {
      for (const opt of cfg.ssh_options) {
        args.push("-o", String(opt));
      }
    }
    args.push(cfg.target);
    return args;
  }

  async _dispatchSsh(cfg, toolName, args) {
    if (toolName === "shell_session_reset") {
      const sid = args.session_id || "default";
      if (sid === "*") {
        let cleared = 0;
        for (const k of Array.from(this.sshSessions.keys())) {
          if (k.startsWith(`${cfg.id}:`)) {
            this.sshSessions.delete(k);
            cleared++;
          }
        }
        return {
          isError: false,
          content: [{ type: "text", text: JSON.stringify({ reset: "all", node: cfg.id, clearedSessions: cleared }, null, 2) }],
        };
      }
      const key = `${cfg.id}:${sid}`;
      const existed = this.sshSessions.delete(key);
      return {
        isError: false,
        content: [{ type: "text", text: JSON.stringify({ node: cfg.id, session_id: sid, existed }, null, 2) }],
      };
    }

    if (toolName === "host_status") {
      const probe = await this._runSshCommand(cfg, {
        command: 'printf "%s|%s|%s|%s" "$(uname -s)" "$(uname -m)" "$(hostname)" "$(whoami)"',
        timeout_ms: 10_000,
      });
      const parts = probe.stdout.trim().split("|");
      return {
        isError: !probe.ok,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: probe.ok,
                node: cfg.id,
                type: "ssh",
                target: cfg.target,
                platform: parts[0] || null,
                arch: parts[1] || null,
                hostname: parts[2] || null,
                user: parts[3] || null,
                capabilities: ["shell_exec", "shell_session_reset", "host_status"],
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (toolName !== "shell_exec") {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: false,
                node: cfg.id,
                error: `Tool '${toolName}' is not supported on SSH-only node '${cfg.id}'. Supported tools: shell_exec, shell_session_reset, host_status.`,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    const res = await this._runSshCommand(cfg, args);
    return {
      isError: !res.ok,
      content: [{ type: "text", text: JSON.stringify({ node: cfg.id, ...res }, null, 2) }],
    };
  }

  _runSshCommand(cfg, { command, cwd, env, timeout_ms, session_id, login = true, max_output_bytes }) {
    if (typeof command !== "string" || !command.trim()) {
      throw new Error("Parameter 'command' must be a non-empty string.");
    }
    const timeoutMs = Math.max(500, Math.min(600_000, Number(timeout_ms) || 30_000));
    const maxBytes = Math.max(1024, Math.min(2 * 1024 * 1024, Number(max_output_bytes) || SSH_MAX_OUTPUT_BYTES));

    const sessKey = session_id ? `${cfg.id}:${session_id}` : null;
    const sess = sessKey ? this.sshSessions.get(sessKey) || { cwd: null, env: {} } : null;
    if (sess && env && typeof env === "object") {
      Object.assign(sess.env, env);
    }

    const effectiveCwd = cwd || sess?.cwd || cfg.default_cwd || null;
    const mergedEnv = { ...(sess?.env || {}), ...(env && typeof env === "object" ? env : {}) };
    const envPrefix = Object.entries(mergedEnv)
      .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      .map(([k, v]) => `export ${k}=${shellQuotePosix(v)};`)
      .join(" ");

    const pwdMarker = `__HOST_REPL_SSH_PWD_${crypto.randomBytes(6).toString("hex")}__`;
    const parts = [];
    if (login !== false) {
      parts.push(
        '{ [ -f "$HOME/.bash_profile" ] && . "$HOME/.bash_profile" || [ -f "$HOME/.profile" ] && . "$HOME/.profile"; } >/dev/null 2>&1 || true; [ -d "$HOME/.local/bin" ] && case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH"; export PATH ;; esac'
      );
    }
    if (envPrefix) parts.push(envPrefix);
    if (effectiveCwd) parts.push(`cd ${shellQuotePosix(effectiveCwd)} || exit 1`);
    parts.push(command);
    const remoteScript = sess
      ? `${parts.join("\n")}\n__rc=$?\nprintf "\\n${pwdMarker}%s${pwdMarker}" "$PWD"\nexit $__rc`
      : parts.join("\n");

    const sshArgs = [...this._buildSshBaseArgs(cfg), remoteScript];
    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;

      const child = spawn("ssh", sshArgs, { stdio: ["ignore", "pipe", "pipe"] });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      }, timeoutMs);

      child.stdout.on("data", (chunk) => {
        const r = appendLimited(stdoutChunks, stdoutBytes, chunk, maxBytes);
        stdoutBytes = r.totalBytes;
        if (r.truncated) stdoutTruncated = true;
      });
      child.stderr.on("data", (chunk) => {
        const r = appendLimited(stderrChunks, stderrBytes, chunk, maxBytes);
        stderrBytes = r.totalBytes;
        if (r.truncated) stderrTruncated = true;
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        let stdout = Buffer.concat(stdoutChunks).toString("utf8");
        let finalCwd = effectiveCwd;
        if (sess) {
          const markerRe = new RegExp(`\\n?${pwdMarker}(.*?)${pwdMarker}$`);
          const m = stdout.match(markerRe);
          if (m) {
            finalCwd = m[1].trim() || finalCwd;
            stdout = stdout.slice(0, m.index);
          }
          sess.cwd = finalCwd;
          this.sshSessions.set(sessKey, sess);
        }

        resolve({
          ok: !timedOut && code === 0,
          exit_code: code,
          signal: signal || null,
          timed_out: timedOut,
          cwd: finalCwd,
          session_id: session_id || null,
          duration_ms: Date.now() - startedAt,
          stdout,
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          stdout_truncated: stdoutTruncated,
          stderr_truncated: stderrTruncated,
        });
      });
    });
  }

  async probeNode(id) {
    const cfg = this.nodes.get(id);
    if (!cfg || (cfg.type !== "ssh" && cfg.type !== "http")) return null;
    const res =
      cfg.type === "ssh"
        ? await probeSshBanner(cfg.target, cfg.port || 22, this.probeTimeoutMs)
        : await probeHttpEndpoint(cfg.url, this.probeTimeoutMs);
    if (this.nodes.get(id) === cfg) {
      this.probeStatus.set(id, {
        ...res,
        checkedAt: new Date().toISOString(),
      });
    }
    return this.probeStatus.get(id) || null;
  }

  async probeAllRemoteNodes() {
    const ids = [];
    for (const [id, cfg] of this.nodes.entries()) {
      if (cfg.type === "ssh" || cfg.type === "http") {
        ids.push(id);
      }
    }
    if (ids.length === 0) return;
    await Promise.allSettled(ids.map((id) => this.probeNode(id)));
  }

  startHealthProbes() {
    if (!this.enabled || this.probeTimer || !(this.probeIntervalMs > 0)) return;
    void this.probeAllRemoteNodes();
    this.probeTimer = setInterval(() => {
      void this.probeAllRemoteNodes();
    }, this.probeIntervalMs);
    this.probeTimer.unref();
  }

  stopHealthProbes() {
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
  }

  cleanupAll() {
    this.stopHealthProbes();
    for (const [, conn] of this.agentConnections.entries()) {
      clearInterval(conn.heartbeat);
      if (!conn.res.writableEnded) {
        try {
          conn.res.end();
        } catch {
          // ignore
        }
      }
    }
    this.agentConnections.clear();
    for (const [, pending] of this.pendingAgentCalls.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Hub shutting down"));
    }
    this.pendingAgentCalls.clear();
  }
}
