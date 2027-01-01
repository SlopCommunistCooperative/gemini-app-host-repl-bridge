import {
  AGENT_CLOSE_CODE_REPLACED,
  AGENT_CLOSE_CODE_REVOKED,
  DEFAULT_AGENT_CAPABILITIES,
  MAX_ENROLL_BODY_BYTES,
  extractBearerToken,
  mergeNodes,
  parseAutoApproveFlag,
  parseMaxDynamicNodes,
  resolveDefaultNodeId,
  timingSafeEqualUtf8,
  validateEnrollRequest,
} from "../../src/hub/enroll-core.ts";
import { WorkerDashboardUI } from "./dashboard.mjs";
import { WorkerExternalIdp } from "./idp.mjs";
import { handleMcpMessage } from "./mcp-tools.mjs";
import { WorkerOAuthProvider } from "./oauth.mjs";
import {
  corsHeaders,
  decodeBase64Json,
  jsonResponse,
  randomHex,
  randomUrlSafe,
  readBodyLimited,
  sha256Hex,
  textResponse,
  timingSafeEqualStr,
} from "./utils.mjs";

const DEFAULT_DISPATCH_TIMEOUT_MS = 45_000;
const MAX_AUDIT_ROWS = 500;
// Kept for each machine on top of those, so that a busy one does not push out the others.
const MAX_AUDIT_ROWS_PER_NODE = 50;
const AUDIT_SWEEP_EVERY = 50;
const DEFAULT_NODE_META_KEY = "default_node";
const NO_STORE = { "Cache-Control": "no-store" };

function parseJsonList(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export class HubCore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.startedAt = Date.now();
    this.pendingCalls = new Map();
    this.deletedSessions = new Set();

    if (
      typeof WebSocketRequestResponsePair === "function" &&
      typeof ctx.setWebSocketAutoResponse === "function"
    ) {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }

    this.enrollToken = env.ENROLL_TOKEN ? String(env.ENROLL_TOKEN).trim() : "";
    this.enrollAutoApprove = parseAutoApproveFlag(env.ENROLL_AUTO_APPROVE);
    this.maxDynamicNodes = parseMaxDynamicNodes(env.MAX_DYNAMIC_NODES);

    this._initSchema();
    this._loadNodesConfig();

    this.staticToken = env.HOST_REPL_TOKEN ? String(env.HOST_REPL_TOKEN).trim() : "";

    this.idp = new WorkerExternalIdp({
      sql: this.sql,
      env,
      issueSession: (url, user) => this.dashboard.issueSessionCookie(url, user),
      renderError: (req, msg, status) => this.dashboard.renderLoginError(req, msg, status),
    });

    this.oauth = new WorkerOAuthProvider({
      sql: this.sql,
      env,
      writeAudit: (entry) => this.writeAudit(entry),
      externalIdp: this.idp,
      getBrowserSession: (req) => this.dashboard.getSession(req),
    });

    this.dashboard = new WorkerDashboardUI({
      sql: this.sql,
      env,
      externalIdp: this.idp,
      isBearerAuthorized: (req) => this.isAuthorized(req),
      nodeAdmin: {
        list: () => this.adminListNodes(),
        create: (payload) => this.adminCreateNode(payload),
        approve: (id) => this.approveNode(id),
        rotateToken: (id) => this.rotateNodeToken(id),
        remove: (id) => this.removeNode(id),
        setDefault: (id) => this.setDefaultNode(id),
      },
      oauthAdmin: {
        isEnabled: () => this.oauth.enabled,
        listClients: () => this.oauth.listClients(),
        updateClientAlias: (id, alias) => this.oauth.updateClientAlias(id, alias),
        cleanupUnusedClients: () => this.oauth.cleanupUnusedClients(),
        revokeClient: (id) => this.oauth.revokeClient(id),
      },
      getFleetData: (node) => {
        const listed = this.listNodes({ includePending: true });
        const lastUsed = this._getLastUsed();
        return {
          ok: true,
          now: Date.now(),
          runtime: "cloudflare-workers-do",
          hub: {
            enabled: true,
            default_node: listed.default_node,
            total_nodes: listed.total_nodes,
            online_nodes: listed.online_nodes,
            pending_nodes: listed.pending_nodes,
            features: this.getFeatures(),
            hostname: "cloudflare-workers-do",
            platform: "workers",
            arch: "v8",
            node_version: "CF Workers DO",
            uptime_ms: Date.now() - this.startedAt,
            active_sessions: 0,
            active_sse_streams: 0,
            shell: null,
            js_repl: null,
            oauth: this.oauth.getStats(),
          },
          nodes: listed.nodes.map((n) => ({
            ...n,
            last_used_at: lastUsed.has(n.id) ? new Date(lastUsed.get(n.id)).toISOString() : null,
          })),
          audit: this.getRecentAudit(50, node),
        };
      },
    });
  }

  _initSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS node_info_cache (
        node_id TEXT PRIMARY KEY,
        info_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS registered_nodes (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL DEFAULT 'agent',
        status TEXT NOT NULL DEFAULT 'active',
        token_hash TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hub_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    try {
      this.sql.exec(
        "CREATE INDEX IF NOT EXISTS audit_log_node ON audit_log (json_extract(payload_json, '$.node'), id)"
      );
    } catch {
      // Only makes reading one machine's records cheaper
    }
  }

  /** Static nodes come from env (NODES_CONFIG / NODE_TOKEN); dynamic ones from SQLite. */
  _loadNodesConfig() {
    this._loadStaticNodes();
    this._loadDynamicNodes();
    this._rebuildNodes();
  }

  _loadStaticNodes() {
    this.staticNodes = new Map();
    this.staticDefaultNodeId = null;
    this.configWarnings = [];

    const rawConfig = this.env.NODES_CONFIG ? String(this.env.NODES_CONFIG).trim() : "";
    if (rawConfig) {
      let parsed;
      try {
        parsed = JSON.parse(rawConfig);
      } catch (err) {
        this.configWarnings.push(`Invalid NODES_CONFIG JSON: ${err?.message || err}`);
        return;
      }

      if (parsed.local_node) {
        this.configWarnings.push("local_node is ignored on Cloudflare Workers (no host shell).");
      }

      const entries = Array.isArray(parsed.nodes) ? parsed.nodes : [];
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const id = String(entry.id || "").trim();
        if (!id) continue;
        if (entry.type === "ssh") {
          this.configWarnings.push(`SSH node '${id}' is not supported on Cloudflare Workers; skipped.`);
          continue;
        }
        if (entry.type !== "agent" && entry.type !== "http") {
          this.configWarnings.push(`Unsupported node type '${entry.type}' for '${id}'; skipped.`);
          continue;
        }
        if (entry.type === "agent" && !entry.token) {
          this.configWarnings.push(`Agent node '${id}' missing token; skipped.`);
          continue;
        }
        if (entry.type === "http" && !entry.url) {
          this.configWarnings.push(`HTTP node '${id}' missing url; skipped.`);
          continue;
        }
        this.staticNodes.set(id, {
          ...entry,
          id,
          description: entry.description || "",
          tags: Array.isArray(entry.tags) ? entry.tags : [],
          status: "active",
        });
      }

      if (parsed.default_node && this.staticNodes.has(parsed.default_node)) {
        this.staticDefaultNodeId = parsed.default_node;
      } else {
        this.staticDefaultNodeId = this.staticNodes.keys().next().value || null;
      }
      return;
    }

    // Single-node shortcut via NODE_ID + NODE_TOKEN
    const nodeToken = this.env.NODE_TOKEN ? String(this.env.NODE_TOKEN).trim() : "";
    if (nodeToken) {
      const nodeId = (this.env.NODE_ID ? String(this.env.NODE_ID).trim() : "") || "default";
      this.staticNodes.set(nodeId, {
        id: nodeId,
        type: "agent",
        token: nodeToken,
        description: this.env.NODE_DESCRIPTION || "Remote reverse-tunnel agent",
        tags: ["agent"],
        status: "active",
      });
      this.staticDefaultNodeId = nodeId;
    }
  }

  /** One SELECT per DO instantiation (or admin change); never touched on idle / ping. */
  _loadDynamicNodes() {
    this.dynamicNodes = new Map();
    const rows = this.sql
      .exec(
        "SELECT id, type, status, token_hash, description, tags_json, capabilities_json, created_at, updated_at FROM registered_nodes ORDER BY created_at, id"
      )
      .toArray();
    for (const row of rows) {
      const id = String(row.id);
      this.dynamicNodes.set(id, {
        id,
        type: "agent",
        status: row.status === "pending" ? "pending" : "active",
        token_hash: String(row.token_hash),
        description: String(row.description || ""),
        tags: parseJsonList(row.tags_json),
        capabilities: parseJsonList(row.capabilities_json),
        created_at: Number(row.created_at),
        updated_at: Number(row.updated_at),
      });
    }
  }

  _getPersistedDefault() {
    const rows = this.sql
      .exec("SELECT value FROM hub_meta WHERE key = ?", DEFAULT_NODE_META_KEY)
      .toArray();
    return rows.length > 0 ? String(rows[0].value) : null;
  }

  /** Merges static (always wins) and dynamic nodes, then resolves the default node. */
  _rebuildNodes() {
    this.nodes = mergeNodes(this.staticNodes.values(), this.dynamicNodes.values());
    const activeNodeIds = [];
    for (const [id, cfg] of this.nodes) {
      if (cfg.status !== "pending") activeNodeIds.push(id);
    }
    this.defaultNodeId = resolveDefaultNodeId({
      persistedDefault: this._getPersistedDefault(),
      staticDefault: this.staticDefaultNodeId,
      activeNodeIds,
    });
  }

  _refreshDynamicNodes() {
    this._loadDynamicNodes();
    this._rebuildNodes();
  }

  getFeatures() {
    return {
      dynamic_nodes: true,
      enroll_enabled: Boolean(this.enrollToken),
      enroll_auto_approve: this.enrollAutoApprove,
    };
  }

  writeAudit(entry) {
    try {
      const ts = Date.now();
      this.sql.exec(
        "INSERT INTO audit_log (ts, payload_json) VALUES (?, ?)",
        ts,
        JSON.stringify({ ts: new Date(ts).toISOString(), ...entry })
      );
      if (entry.tool && this.nodes.has(entry.node)) this.lastUsed?.set(entry.node, ts);
      const [{ id }] = this.sql.exec("SELECT MAX(id) AS id FROM audit_log").toArray();
      if (id % AUDIT_SWEEP_EVERY === 0) this._sweepAudit(id);
    } catch {
      // ignore audit write errors
    }
  }

  /** Removes old records. Those of machines no longer configured count as the hub's own. */
  _sweepAudit(newestId) {
    this.sql.exec(
      `DELETE FROM audit_log WHERE id <= ? AND id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY (
              SELECT value FROM json_each(?) WHERE value = json_extract(payload_json, '$.node')
            )
            ORDER BY id DESC
          ) AS age FROM audit_log
        ) WHERE age > ?
      )`,
      newestId - MAX_AUDIT_ROWS,
      JSON.stringify([...this.nodes.keys()]),
      MAX_AUDIT_ROWS_PER_NODE
    );
  }

  /** Newest first: the last records overall, then older ones of `node` until it has as many of its own. */
  getRecentAudit(limit = 50, node = null) {
    const rows = this.sql
      .exec("SELECT id, payload_json FROM audit_log ORDER BY id DESC LIMIT ?", limit)
      .toArray();
    if (node && rows.length === limit) {
      const oldest = rows[limit - 1].id;
      const own = this.sql
        .exec(
          "SELECT id, payload_json FROM audit_log WHERE json_extract(payload_json, '$.node') = ? ORDER BY id DESC LIMIT ?",
          node,
          limit
        )
        .toArray();
      rows.push(...own.filter((r) => r.id < oldest));
    }
    return rows.map((r) => {
      try {
        return JSON.parse(r.payload_json);
      } catch {
        return {};
      }
    });
  }

  /** When a tool was last called on each machine. Read once, then kept current by writeAudit. */
  _getLastUsed() {
    if (!this.lastUsed) {
      const rows = this.sql
        .exec(
          `SELECT json_extract(payload_json, '$.node') AS node, MAX(ts) AS ts FROM audit_log
           WHERE json_extract(payload_json, '$.tool') IS NOT NULL GROUP BY 1`
        )
        .toArray();
      this.lastUsed = new Map(rows.map((r) => [r.node, Number(r.ts)]));
    }
    return this.lastUsed;
  }

  _getCachedNodeInfo(nodeId) {
    const rows = this.sql
      .exec("SELECT info_json FROM node_info_cache WHERE node_id = ?", nodeId)
      .toArray();
    if (rows.length === 0) return null;
    try {
      return JSON.parse(rows[0].info_json);
    } catch {
      return null;
    }
  }

  _saveCachedNodeInfo(nodeId, info) {
    if (!info || Object.keys(info).length === 0) return;
    this.sql.exec(
      "INSERT OR REPLACE INTO node_info_cache (node_id, info_json, updated_at) VALUES (?, ?, ?)",
      nodeId,
      JSON.stringify(info),
      Date.now()
    );
  }

  _getActiveAgentSockets(nodeId) {
    if (typeof this.ctx.getWebSockets !== "function") return [];
    return this.ctx.getWebSockets(nodeId);
  }

  _closeNodeSockets(nodeId, code, reason) {
    for (const ws of this._getActiveAgentSockets(nodeId)) {
      try {
        ws.close(code, reason);
      } catch {
        // ignore
      }
    }
  }

  async _authenticateAgent(request) {
    const token = extractBearerToken(request.headers.get("authorization"));
    if (!token) return { status: "unauthorized" };

    let presentedHash = null;
    const matches = async (cfg) => {
      if (cfg.source === "dynamic") {
        if (presentedHash === null) presentedHash = await sha256Hex(token);
        return timingSafeEqualStr(cfg.token_hash, presentedHash);
      }
      return timingSafeEqualStr(cfg.token, token);
    };

    const requestedId = request.headers.get("x-node-id")?.trim() || null;
    if (requestedId) {
      const cfg = this.nodes.get(requestedId);
      if (cfg && cfg.type === "agent" && (await matches(cfg))) {
        return { status: cfg.status === "pending" ? "pending" : "ok", cfg };
      }
      return { status: "unauthorized" };
    }

    for (const cfg of this.nodes.values()) {
      if (cfg.type === "agent" && (await matches(cfg))) {
        return { status: cfg.status === "pending" ? "pending" : "ok", cfg };
      }
    }
    return { status: "unauthorized" };
  }

  async authenticateRequest(request, { recordUsage = true } = {}) {
    if (this.staticToken) {
      const auth = request.headers.get("authorization") || "";
      if (timingSafeEqualStr(auth, `Bearer ${this.staticToken}`)) {
        return {
          auth_type: "static_token",
          client_id: null,
          client_name: null,
          alias: null,
        };
      }
    }
    return this.oauth.validateAccessToken(request, { recordUsage });
  }

  async isAuthorized(request) {
    return Boolean(await this.authenticateRequest(request, { recordUsage: false }));
  }

  listNodes({ includePending = false } = {}) {
    const list = [];
    let totalActive = 0;
    let onlineActive = 0;
    let pendingCount = 0;

    for (const [id, cfg] of this.nodes.entries()) {
      const source = cfg.source || "static";
      const status = cfg.status === "pending" ? "pending" : "active";
      const isPending = status === "pending";

      if (cfg.type === "agent") {
        if (isPending) {
          pendingCount++;
          if (!includePending) continue;
        }
        const sockets = isPending ? [] : this._getActiveAgentSockets(id);
        const activeWs = sockets.length > 0 ? sockets[sockets.length - 1] : null;
        if (!isPending) {
          totalActive++;
          if (activeWs) onlineActive++;
        }
        const att = activeWs?.deserializeAttachment?.() || null;
        const attInfo = att?.info && Object.keys(att.info).length > 0 ? att.info : null;
        const info = attInfo || this._getCachedNodeInfo(id) || null;
        const caps =
          Array.isArray(info?.capabilities) && info.capabilities.length > 0
            ? info.capabilities
            : Array.isArray(cfg.capabilities) && cfg.capabilities.length > 0
              ? cfg.capabilities
              : [...DEFAULT_AGENT_CAPABILITIES];
        list.push({
          id,
          type: "agent",
          source,
          status,
          transport: "websocket",
          online: Boolean(activeWs),
          is_default: id === this.defaultNodeId,
          description: cfg.description,
          tags: cfg.tags,
          platform: info?.platform || null,
          arch: info?.arch || null,
          hostname: info?.hostname || null,
          node_version: info?.node_version || null,
          default_shell: info?.default_shell || null,
          connected_at: att?.connectedAt ? new Date(att.connectedAt).toISOString() : null,
          capabilities: caps,
        });
      } else if (cfg.type === "http") {
        totalActive++;
        onlineActive++;
        list.push({
          id,
          type: "http",
          source,
          status: "active",
          online: true,
          is_default: id === this.defaultNodeId,
          description: cfg.description,
          tags: cfg.tags,
          url: cfg.url,
          capabilities: [...DEFAULT_AGENT_CAPABILITIES],
        });
      }
    }
    return {
      ok: true,
      default_node: this.defaultNodeId,
      total_nodes: totalActive,
      online_nodes: onlineActive,
      pending_nodes: pendingCount,
      nodes: list,
    };
  }

  adminListNodes() {
    const listed = this.listNodes({ includePending: true });
    const lastUsed = this._getLastUsed();
    return {
      ok: true,
      default_node: listed.default_node,
      total_nodes: listed.total_nodes,
      online_nodes: listed.online_nodes,
      pending_nodes: listed.pending_nodes,
      max_dynamic_nodes: this.maxDynamicNodes,
      dynamic_count: this.dynamicNodes.size,
      features: this.getFeatures(),
      nodes: listed.nodes.map((n) => ({
        ...n,
        last_used_at: lastUsed.has(n.id) ? new Date(lastUsed.get(n.id)).toISOString() : null,
      })),
    };
  }

  approveNode(nodeId) {
    const cfg = this.nodes.get(nodeId);
    if (!cfg) {
      return { ok: false, status: 404, error: `Unknown node '${nodeId}'.` };
    }
    if (cfg.source === "static") {
      return { ok: false, status: 400, error: "Static nodes cannot be modified dynamically." };
    }
    if (cfg.status === "pending") {
      this.sql.exec(
        "UPDATE registered_nodes SET status = 'active', updated_at = ? WHERE id = ?",
        Date.now(),
        nodeId
      );
      this._refreshDynamicNodes();
      this.writeAudit({ event: "node_approved", node: nodeId });
    }
    return {
      ok: true,
      node_id: nodeId,
      status: "active",
      default_node: this.defaultNodeId,
    };
  }

  async adminCreateNode(payload) {
    const validated = validateEnrollRequest(payload);
    if (!validated.ok) {
      return { ok: false, status: validated.status, error: validated.error };
    }
    const { nodeId, description, tags, capabilities, info } = validated.value;
    if (this.nodes.has(nodeId)) {
      return { ok: false, status: 409, error: `Node '${nodeId}' is already registered.` };
    }
    if (this.dynamicNodes.size >= this.maxDynamicNodes) {
      return {
        ok: false,
        status: 429,
        error: `Dynamic node limit reached (${this.maxDynamicNodes}).`,
      };
    }
    const nodeToken = `nt_${randomUrlSafe(32)}`;
    const tokenHash = await sha256Hex(nodeToken);
    if (this.nodes.has(nodeId)) {
      return { ok: false, status: 409, error: `Node '${nodeId}' is already registered.` };
    }
    if (this.dynamicNodes.size >= this.maxDynamicNodes) {
      return {
        ok: false,
        status: 429,
        error: `Dynamic node limit reached (${this.maxDynamicNodes}).`,
      };
    }
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO registered_nodes
        (id, type, status, token_hash, description, tags_json, capabilities_json, created_at, updated_at)
       VALUES (?, 'agent', 'active', ?, ?, ?, ?, ?, ?)`,
      nodeId,
      tokenHash,
      description,
      JSON.stringify(tags),
      JSON.stringify(capabilities),
      now,
      now
    );
    this._saveCachedNodeInfo(nodeId, info);
    this._refreshDynamicNodes();
    this.writeAudit({
      event: "node_registered",
      node: nodeId,
      status: "active",
      source: "admin",
      platform: info.platform || null,
      hostname: info.hostname || null,
    });
    return {
      ok: true,
      node_id: nodeId,
      node_token: nodeToken,
      status: "active",
    };
  }

  async rotateNodeToken(nodeId) {
    const cfg = this.nodes.get(nodeId);
    if (!cfg) {
      return { ok: false, status: 404, error: `Unknown node '${nodeId}'.` };
    }
    if (cfg.source === "static") {
      return { ok: false, status: 400, error: "Static nodes cannot be modified dynamically." };
    }
    const newToken = `nt_${randomUrlSafe(32)}`;
    const tokenHash = await sha256Hex(newToken);
    const current = this.nodes.get(nodeId);
    if (!current || current.source === "static") {
      return { ok: false, status: 404, error: `Unknown node '${nodeId}'.` };
    }
    this.sql.exec(
      "UPDATE registered_nodes SET token_hash = ?, updated_at = ? WHERE id = ?",
      tokenHash,
      Date.now(),
      nodeId
    );
    this._refreshDynamicNodes();
    this._closeNodeSockets(nodeId, AGENT_CLOSE_CODE_REVOKED, "Token rotated");
    this.writeAudit({ event: "node_token_rotated", node: nodeId });
    return {
      ok: true,
      node_id: nodeId,
      node_token: newToken,
    };
  }

  removeNode(nodeId) {
    const cfg = this.nodes.get(nodeId);
    if (!cfg) {
      return { ok: false, status: 404, error: `Unknown node '${nodeId}'.` };
    }
    if (cfg.source === "static") {
      return { ok: false, status: 400, error: "Static nodes cannot be modified dynamically." };
    }
    this.sql.exec("DELETE FROM registered_nodes WHERE id = ?", nodeId);
    this.sql.exec("DELETE FROM node_info_cache WHERE node_id = ?", nodeId);
    this.sql.exec(
      "DELETE FROM hub_meta WHERE key = ? AND value = ?",
      DEFAULT_NODE_META_KEY,
      nodeId
    );
    this._refreshDynamicNodes();
    this._closeNodeSockets(nodeId, AGENT_CLOSE_CODE_REVOKED, "Node revoked");
    this.writeAudit({ event: "node_removed", node: nodeId });
    return {
      ok: true,
      node_id: nodeId,
      removed: true,
      default_node: this.defaultNodeId,
    };
  }

  setDefaultNode(nodeId) {
    const cfg = this.nodes.get(nodeId);
    if (!cfg) {
      return { ok: false, status: 404, error: `Unknown node '${nodeId}'.` };
    }
    if (cfg.status === "pending") {
      return {
        ok: false,
        status: 409,
        error: "Pending node cannot be set as default before approval.",
      };
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO hub_meta (key, value) VALUES (?, ?)",
      DEFAULT_NODE_META_KEY,
      nodeId
    );
    this.defaultNodeId = nodeId;
    this.writeAudit({ event: "default_node_changed", node: nodeId });
    return {
      ok: true,
      default_node: nodeId,
    };
  }

  resolveNodeId(requestedNode) {
    const target = requestedNode ? String(requestedNode).trim() : this.defaultNodeId;
    if (!target) {
      throw new Error("No target node specified and no default_node configured.");
    }
    const cfg = this.nodes.get(target);
    if (!cfg) {
      const available = Array.from(this.nodes.values())
        .filter((c) => c.status !== "pending")
        .map((c) => c.id)
        .join(", ");
      throw new Error(`Unknown node '${target}'. Available nodes: ${available || "(none)"}`);
    }
    if (cfg.status === "pending") {
      throw new Error(`Agent node '${target}' is pending approval.`);
    }
    return target;
  }

  async dispatchToNode(requestedNode, toolName, args = {}) {
    const nodeId = this.resolveNodeId(requestedNode);
    const cfg = this.nodes.get(nodeId);
    if (cfg.type === "agent") {
      const mcpResult = await this._dispatchAgentWs(cfg, toolName, args);
      return { nodeId, mcpResult };
    }
    if (cfg.type === "http") {
      const mcpResult = await this._dispatchHttp(cfg, toolName, args);
      return { nodeId, mcpResult };
    }
    throw new Error(`Unsupported node type: ${cfg.type}`);
  }

  _dispatchAgentWs(cfg, toolName, args) {
    const sockets = this._getActiveAgentSockets(cfg.id);
    if (sockets.length === 0) {
      throw new Error(`Agent node '${cfg.id}' is currently offline.`);
    }
    const ws = sockets[sockets.length - 1];
    const reqId = `req_${randomHex(8)}`;
    const timeoutMs = Math.max(
      DEFAULT_DISPATCH_TIMEOUT_MS,
      (Number(args?.timeout_ms) || 30_000) + 15_000
    );

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(reqId);
        reject(new Error(`Timed out waiting for agent node '${cfg.id}' (${timeoutMs}ms)`));
      }, timeoutMs);

      this.pendingCalls.set(reqId, {
        nodeId: cfg.id,
        timer,
        resolve: (payload) => {
          if (payload.error || payload.ok === false) {
            resolve({
              isError: true,
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    { ok: false, node: cfg.id, error: payload.error || "Agent returned error" },
                    null,
                    2
                  ),
                },
              ],
            });
            return;
          }
          resolve(payload.mcpResult);
        },
        reject,
      });

      try {
        ws.send(JSON.stringify({ type: "call", req_id: reqId, tool: toolName, args }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingCalls.delete(reqId);
        reject(new Error(`Failed to send call to agent node '${cfg.id}': ${err?.message || err}`));
      }
    });
  }

  async _dispatchHttp(cfg, toolName, args) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (cfg.token) {
      headers.Authorization = `Bearer ${cfg.token}`;
    }
    const res = await fetch(cfg.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: randomHex(6),
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`HTTP node '${cfg.id}' returned ${res.status}: ${txt.slice(0, 200)}`);
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    let rpcResp;
    if (ct.includes("text/event-stream")) {
      const text = await res.text();
      const dataLine = text
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .pop();
      rpcResp = JSON.parse(dataLine || "{}");
    } else {
      rpcResp = await res.json();
    }
    if (rpcResp?.error) {
      throw new Error(rpcResp.error.message || JSON.stringify(rpcResp.error));
    }
    return rpcResp?.result;
  }

  async _handleAgentRegister(request) {
    if (!this.enrollToken) {
      return jsonResponse(
        { ok: false, error: "Dynamic host enrollment is not enabled on this hub." },
        403,
        NO_STORE
      );
    }
    const presented = extractBearerToken(request.headers.get("authorization"));
    if (!presented || !timingSafeEqualUtf8(presented, this.enrollToken)) {
      return jsonResponse({ ok: false, error: "Unauthorized enrollment token." }, 401, NO_STORE);
    }

    const raw = await readBodyLimited(request, MAX_ENROLL_BODY_BYTES);
    if (raw === null) {
      return jsonResponse({ ok: false, error: "Enrollment payload too large." }, 413, NO_STORE);
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return jsonResponse({ ok: false, error: "Invalid JSON body." }, 400, NO_STORE);
    }

    const validated = validateEnrollRequest(parsed);
    if (!validated.ok) {
      return jsonResponse({ ok: false, error: validated.error }, validated.status, NO_STORE);
    }

    const { nodeId, description, tags, capabilities, info } = validated.value;
    if (this.nodes.has(nodeId)) {
      return jsonResponse(
        { ok: false, error: `Node '${nodeId}' is already registered.` },
        409,
        NO_STORE
      );
    }
    if (this.dynamicNodes.size >= this.maxDynamicNodes) {
      return jsonResponse(
        { ok: false, error: `Dynamic node limit reached (${this.maxDynamicNodes}).` },
        429,
        NO_STORE
      );
    }

    const nodeToken = `nt_${randomUrlSafe(32)}`;
    const tokenHash = await sha256Hex(nodeToken);

    // Re-check after async hash in case of concurrent enrollment requests
    if (this.nodes.has(nodeId)) {
      return jsonResponse(
        { ok: false, error: `Node '${nodeId}' is already registered.` },
        409,
        NO_STORE
      );
    }
    if (this.dynamicNodes.size >= this.maxDynamicNodes) {
      return jsonResponse(
        { ok: false, error: `Dynamic node limit reached (${this.maxDynamicNodes}).` },
        429,
        NO_STORE
      );
    }

    const status = this.enrollAutoApprove ? "active" : "pending";
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO registered_nodes
        (id, type, status, token_hash, description, tags_json, capabilities_json, created_at, updated_at)
       VALUES (?, 'agent', ?, ?, ?, ?, ?, ?, ?)`,
      nodeId,
      status,
      tokenHash,
      description,
      JSON.stringify(tags),
      JSON.stringify(capabilities),
      now,
      now
    );
    this._saveCachedNodeInfo(nodeId, info);
    this._refreshDynamicNodes();
    this.writeAudit({
      event: "node_registered",
      node: nodeId,
      status,
      platform: info.platform || null,
      hostname: info.hostname || null,
    });

    return jsonResponse(
      { ok: true, node_id: nodeId, node_token: nodeToken, status },
      201,
      NO_STORE
    );
  }

  async _handleAgentWsUpgrade(request) {
    const upgradeHeader = (request.headers.get("upgrade") || "").toLowerCase();
    if (upgradeHeader !== "websocket") {
      return textResponse("Expected Upgrade: websocket", 426, { Upgrade: "websocket" });
    }

    const auth = await this._authenticateAgent(request);
    if (auth.status === "pending") {
      return textResponse("Agent node is pending approval", 403);
    }
    if (auth.status !== "ok") {
      return textResponse("Unauthorized agent", 401);
    }
    const { cfg } = auth;

    const info = decodeBase64Json(request.headers.get("x-node-info"));
    this._saveCachedNodeInfo(cfg.id, info);

    // Close previous connections for this node ID
    this._closeNodeSockets(cfg.id, AGENT_CLOSE_CODE_REPLACED, "Replaced by newer connection");

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server, [cfg.id]);
    const connectedAt = Date.now();
    server.serializeAttachment?.({ nodeId: cfg.id, info, connectedAt });
    server.send(JSON.stringify({ type: "ready", node_id: cfg.id }));

    this.writeAudit({
      event: "agent_connected",
      node: cfg.id,
      transport: "websocket",
      platform: info.platform || null,
      hostname: info.hostname || null,
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    if (text === "ping") {
      try {
        ws.send("pong");
      } catch {
        // ignore
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    const att = ws.deserializeAttachment?.() || {};
    const nodeId = att.nodeId || null;

    if (msg.type === "info" && nodeId && msg.info && typeof msg.info === "object") {
      const merged = { ...(att.info || {}), ...msg.info };
      ws.serializeAttachment?.({ ...att, info: merged });
      this._saveCachedNodeInfo(nodeId, merged);
      return;
    }

    if (msg.type === "result" && msg.req_id) {
      const pending = this.pendingCalls.get(msg.req_id);
      if (!pending || (nodeId && pending.nodeId !== nodeId)) {
        return;
      }
      clearTimeout(pending.timer);
      this.pendingCalls.delete(msg.req_id);
      pending.resolve(msg);
    }
  }

  async webSocketClose(ws) {
    this._cleanupClosedSocket(ws);
  }

  async webSocketError(ws) {
    this._cleanupClosedSocket(ws);
  }

  _cleanupClosedSocket(ws) {
    const att = ws.deserializeAttachment?.() || {};
    const nodeId = att.nodeId;
    if (!nodeId) return;

    // Only reject pending calls if no other live socket exists for this nodeId
    const remaining = this._getActiveAgentSockets(nodeId).filter((s) => s !== ws);
    if (remaining.length > 0) return;

    this.writeAudit({ event: "agent_disconnected", node: nodeId });
    for (const [reqId, pending] of this.pendingCalls.entries()) {
      if (pending.nodeId === nodeId) {
        clearTimeout(pending.timer);
        this.pendingCalls.delete(reqId);
        pending.reject(new Error(`Agent node '${nodeId}' disconnected while executing tool`));
      }
    }
  }

  async _handlePostMcp(request, caller = null) {
    const incomingSessionId = request.headers.get("mcp-session-id");
    if (incomingSessionId && this.deletedSessions.has(incomingSessionId)) {
      return jsonResponse(
        { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found" } },
        404
      );
    }

    let parsed;
    try {
      parsed = await request.json();
    } catch {
      return jsonResponse(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: Invalid JSON" } },
        400
      );
    }

    const isBatch = Array.isArray(parsed);
    const messages = isBatch ? parsed : [parsed];
    const hasInitialize = messages.some((m) => m && m.method === "initialize");

    const sessionId = hasInitialize ? crypto.randomUUID() : incomingSessionId || null;

    const responses = [];
    for (const msg of messages) {
      const resp = await handleMcpMessage(msg, {
        listNodes: () => this.listNodes(),
        dispatchToNode: (node, tool, args) => this.dispatchToNode(node, tool, args),
        writeAudit: (entry) => this.writeAudit(entry),
        caller,
      });
      if (resp !== null) {
        responses.push(resp);
      }
    }

    const extraHeaders = { "Cache-Control": "no-cache" };
    if (sessionId) extraHeaders["Mcp-Session-Id"] = sessionId;

    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: corsHeaders(extraHeaders) });
    }

    const accept = (request.headers.get("accept") || "").toLowerCase();
    const wantsOnlySse = accept.includes("text/event-stream") && !accept.includes("application/json");
    if (wantsOnlySse) {
      const body = responses.map((r) => `event: message\ndata: ${JSON.stringify(r)}\n\n`).join("");
      return new Response(body, {
        status: 200,
        headers: corsHeaders({
          ...extraHeaders,
          "Content-Type": "text/event-stream; charset=utf-8",
        }),
      });
    }

    return jsonResponse(isBatch ? responses : responses[0], 200, extraHeaders);
  }

  _handleGetMcp() {
    // Per MCP Streamable HTTP spec, return 405 when no standalone SSE stream is offered.
    // Returning 200 and closing immediately causes strict clients (e.g. Go MCP SDK) to retry 5x and fail.
    return textResponse("Method Not Allowed", 405, { Allow: "POST, DELETE, OPTIONS" });
  }

  _handleDeleteMcp(request) {
    const sessionId = request.headers.get("mcp-session-id");
    if (sessionId) {
      this.deletedSessions.add(sessionId);
      if (this.deletedSessions.size > 200) {
        const first = this.deletedSessions.values().next().value;
        this.deletedSessions.delete(first);
      }
    }
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/agent/register" && request.method === "POST") {
      return this._handleAgentRegister(request);
    }

    if (pathname === "/agent/ws" && request.method === "GET") {
      return this._handleAgentWsUpgrade(request);
    }

    const idpResp = await this.idp.handleRequest(request, url);
    if (idpResp) return idpResp;

    const oauthResp = await this.oauth.handleRequest(request, url);
    if (oauthResp) return oauthResp;

    const uiResp = await this.dashboard.handleRequest(request, url);
    if (uiResp) return uiResp;

    if (pathname !== "/mcp") {
      return textResponse("Not Found", 404);
    }

    const caller = await this.authenticateRequest(request, {
      recordUsage: request.method === "POST",
    });
    if (!caller) {
      const headers = {};
      if (this.oauth.enabled) {
        headers["WWW-Authenticate"] = this.oauth.getWwwAuthenticateHeader(request);
      }
      return textResponse("Unauthorized", 401, headers);
    }

    if (request.method === "POST") return this._handlePostMcp(request, caller);
    if (request.method === "GET") return this._handleGetMcp(request);
    if (request.method === "DELETE") return this._handleDeleteMcp(request);

    return textResponse("Method Not Allowed", 405, { Allow: "POST, DELETE, OPTIONS" });
  }
}
