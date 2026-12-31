import crypto from "node:crypto";
import os from "node:os";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { AuditLogger } from "../infra/audit.js";
import { type NodeLiveState, normalizeNodeLiveState } from "../runtime/live-state.js";
import { buildLocalNodeConfig, type NodeConfig, parseNodesConfigFile } from "./config.js";
import { DynamicNodeStore } from "./dynamic-store.js";
import {
  DEFAULT_AGENT_CAPABILITIES,
  DEFAULT_MAX_DYNAMIC_NODES,
  type DynamicNodeRecord,
  extractBearerToken,
  type HubFeatures,
  MAX_ENROLL_BODY_BYTES,
  mergeNodes,
  type NodeSource,
  type NodeStatus,
  parseMaxDynamicNodes,
  resolveDefaultNodeId,
  timingSafeEqualUtf8,
  validateEnrollRequest,
} from "./enroll-core.js";
import { HttpNodeExecutor } from "./http-node.js";
import {
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  type NodeProbeStatus,
  probeHttpEndpoint,
  probeSshBanner,
} from "./probes.js";
import { SshNodeExecutor } from "./ssh-node.js";

const AGENT_HEARTBEAT_MS = 20_000;
const DEFAULT_DISPATCH_TIMEOUT_MS = 60_000;
const NO_STORE = { "Cache-Control": "no-store" } as const;

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function generateNodeToken(): string {
  return `nt_${crypto.randomBytes(32).toString("base64url")}`;
}

export interface AgentMetadata {
  platform?: string;
  arch?: string;
  hostname?: string;
  user?: string;
  home?: string;
  node_version?: string;
  default_shell?: string;
  capabilities?: string[];
}

type MergedStaticNode = NodeConfig & { source: "static"; status: "active" };
type MergedDynamicNode = DynamicNodeRecord & { source: "dynamic" };
type MergedNodeConfig = MergedStaticNode | MergedDynamicNode;

interface AgentConnection {
  info: AgentMetadata;
  connectedAt: number;
  sendCall: (msg: { req_id: string; tool: string; args: Record<string, unknown> }) => Promise<void>;
  close: () => void;
}

interface PendingAgentCall {
  nodeId: string;
  timer: NodeJS.Timeout;
  resolve: (payload: { ok?: boolean; mcpResult?: CallToolResult; error?: string }) => void;
  reject: (err: Error) => void;
}

export type AdminActionResult =
  | { ok: true; [key: string]: unknown }
  | { ok: false; status: number; error: string };

export interface NodeRegistryOptions {
  configPath?: string | null;
  hubMode?: boolean;
  localNodeId?: string;
  localNodeDesc?: string;
  localDefaultShell?: string;
  probeIntervalMs?: number;
  probeTimeoutMs?: number;
  auditLogger?: AuditLogger;
  dynamicNodesPath?: string | null;
  enrollToken?: string | null;
  enrollAutoApprove?: boolean;
  maxDynamicNodes?: number;
}

export class NodeRegistry {
  public readonly enabled: boolean;
  public readonly configPath: string | null;
  public defaultNodeId: string | null = "local";
  public localNodeId: string | null = "local";

  private staticNodes = new Map<string, NodeConfig>();
  private staticDefaultNodeId: string | null = null;
  private dynamicNodes = new Map<string, DynamicNodeRecord>();
  private persistedDefaultNodeId: string | null = null;
  private nodes = new Map<string, MergedNodeConfig>();

  private readonly dynamicStore: DynamicNodeStore | null;
  private readonly enrollToken: string | null;
  private readonly enrollAutoApprove: boolean;
  private readonly maxDynamicNodes: number;

  private readonly agentConnections = new Map<string, AgentConnection>();
  private readonly lastAgentInfo = new Map<string, AgentMetadata>();
  private readonly liveStates = new Map<string, NodeLiveState>();
  private readonly pendingAgentCalls = new Map<string, PendingAgentCall>();
  private readonly probeStatus = new Map<string, NodeProbeStatus>();
  private probeTimer: NodeJS.Timeout | null = null;
  private readonly probeIntervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly localDefaultShell: string;
  private readonly auditLogger?: AuditLogger;
  private readonly httpExecutor = new HttpNodeExecutor();
  private readonly sshExecutor = new SshNodeExecutor();

  constructor(opts: NodeRegistryOptions = {}) {
    this.auditLogger = opts.auditLogger;
    this.localDefaultShell =
      opts.localDefaultShell ||
      (process.platform === "win32" ? "powershell.exe" : process.env.SHELL || "/bin/sh");
    this.probeIntervalMs =
      typeof opts.probeIntervalMs === "number" && opts.probeIntervalMs >= 0
        ? opts.probeIntervalMs
        : DEFAULT_PROBE_INTERVAL_MS;
    this.probeTimeoutMs =
      typeof opts.probeTimeoutMs === "number" && opts.probeTimeoutMs > 0
        ? opts.probeTimeoutMs
        : DEFAULT_PROBE_TIMEOUT_MS;

    this.configPath = opts.configPath || null;
    this.enrollToken = opts.enrollToken?.trim() || null;
    this.enrollAutoApprove = opts.enrollAutoApprove ?? true;
    this.maxDynamicNodes = parseMaxDynamicNodes(opts.maxDynamicNodes ?? DEFAULT_MAX_DYNAMIC_NODES);
    this.dynamicStore = opts.dynamicNodesPath ? new DynamicNodeStore(opts.dynamicNodesPath) : null;

    if (this.configPath) {
      const parsed = parseNodesConfigFile(this.configPath);
      this.staticNodes = parsed.nodes;
      this.localNodeId = parsed.localNodeId;
      this.staticDefaultNodeId = parsed.defaultNodeId;
      this.enabled = true;
    } else if (opts.hubMode) {
      const localCfg = buildLocalNodeConfig({
        id: opts.localNodeId || "local",
        description: opts.localNodeDesc,
      });
      this.localNodeId = localCfg.id;
      this.staticDefaultNodeId = localCfg.id;
      this.staticNodes.set(localCfg.id, localCfg);
      this.enabled = true;
    } else {
      this.enabled = false;
    }

    if (this.enabled && this.dynamicStore) {
      this.loadDynamicState();
    }
    this.rebuildMergedNodes();
  }

  private loadDynamicState(): void {
    if (!this.dynamicStore) return;
    const loaded = this.dynamicStore.load();
    this.persistedDefaultNodeId = loaded.default_node;
    this.dynamicNodes.clear();
    for (const rec of loaded.nodes) {
      this.dynamicNodes.set(rec.id, rec);
    }
    for (const [id, info] of Object.entries(loaded.node_info_cache)) {
      if (this.dynamicNodes.has(id) && !this.lastAgentInfo.has(id)) {
        this.lastAgentInfo.set(id, info);
      }
    }
  }

  private persistDynamicState(): void {
    if (!this.dynamicStore) return;
    const nodeInfoCache: Record<string, AgentMetadata> = {};
    for (const id of this.dynamicNodes.keys()) {
      const info = this.lastAgentInfo.get(id);
      if (info && Object.keys(info).length > 0) {
        nodeInfoCache[id] = info;
      }
    }
    this.dynamicStore.save({
      version: 1,
      default_node: this.persistedDefaultNodeId,
      nodes: Array.from(this.dynamicNodes.values()),
      node_info_cache: nodeInfoCache,
    });
  }

  private rebuildMergedNodes(): void {
    const merged = mergeNodes(
      Array.from(this.staticNodes.values()).map((n) => ({ ...n, status: "active" as const })),
      this.dynamicNodes.values(),
    );
    this.nodes = merged as Map<string, MergedNodeConfig>;

    const activeNodeIds: string[] = [];
    for (const [id, cfg] of this.nodes.entries()) {
      if (cfg.status !== "pending") {
        activeNodeIds.push(id);
      }
    }

    this.defaultNodeId = resolveDefaultNodeId({
      persistedDefault: this.persistedDefaultNodeId,
      staticDefault: this.staticDefaultNodeId,
      activeNodeIds,
    });
  }

  setNodeLiveState(nodeId: string, state: NodeLiveState): void {
    this.liveStates.set(nodeId, state);
  }

  getLiveStates(): Record<string, NodeLiveState> {
    const out: Record<string, NodeLiveState> = {};
    for (const [id, state] of this.liveStates.entries()) {
      if (!this.agentConnections.has(id)) continue;
      if (state.bg_jobs.length === 0 && state.js_sessions.length === 0) continue;
      out[id] = state;
    }
    return out;
  }

  getFeatures(): HubFeatures {
    return {
      dynamic_nodes: Boolean(this.enabled && this.dynamicStore),
      enroll_enabled: Boolean(this.enabled && this.dynamicStore && this.enrollToken),
      enroll_auto_approve: this.enrollAutoApprove,
    };
  }

  private closeAgentConnection(nodeId: string): void {
    const conn = this.agentConnections.get(nodeId);
    if (conn) {
      conn.close();
      this.agentConnections.delete(nodeId);
    }
  }

  private static tokenSignature(cfg: MergedNodeConfig | undefined): string | null {
    if (cfg?.type !== "agent") return null;
    if (cfg.source === "static") return `static:${cfg.token}`;
    return `dynamic:${cfg.token_hash}:${cfg.status}`;
  }

  reload(): {
    ok: boolean;
    error?: string;
    total_nodes?: number;
    default_node?: string | null;
    added?: string[];
    removed?: string[];
    online_agents?: number;
  } {
    if (!this.configPath) {
      return { ok: false, error: "No nodes config file configured for reload." };
    }
    const prevNodes = this.nodes;
    const next = parseNodesConfigFile(this.configPath);

    this.staticNodes = next.nodes;
    this.localNodeId = next.localNodeId;
    this.staticDefaultNodeId = next.defaultNodeId;
    this.rebuildMergedNodes();

    const added: string[] = [];
    const removed: string[] = [];
    for (const id of this.nodes.keys()) {
      if (!prevNodes.has(id)) added.push(id);
    }
    for (const id of prevNodes.keys()) {
      if (!this.nodes.has(id)) removed.push(id);
    }

    // Disconnect only agents that were removed or had their token/status changed
    for (const [id, conn] of this.agentConnections.entries()) {
      const prevSig = NodeRegistry.tokenSignature(prevNodes.get(id));
      const nextSig = NodeRegistry.tokenSignature(this.nodes.get(id));
      if (!nextSig || !prevSig || !timingSafeEqualUtf8(prevSig, nextSig)) {
        conn.close();
        this.agentConnections.delete(id);
        this.lastAgentInfo.delete(id);
      }
    }

    for (const id of removed) {
      this.lastAgentInfo.delete(id);
      this.probeStatus.delete(id);
      void this.httpExecutor.closeNode(id);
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

  resolveNodeId(requestedNode?: string): string {
    const target = requestedNode ? requestedNode.trim() : this.defaultNodeId;
    if (!target) {
      throw new Error("No target node specified and no default_node configured.");
    }
    const cfg = this.nodes.get(target);
    if (!cfg) {
      const available = Array.from(this.nodes.entries())
        .filter(([, n]) => n.status !== "pending")
        .map(([id]) => id)
        .join(", ");
      throw new Error(`Unknown node '${target}'. Available nodes: ${available || "(none)"}`);
    }
    if (cfg.status === "pending") {
      throw new Error(`Node '${target}' is pending approval.`);
    }
    return target;
  }

  isLocalNode(nodeId: string): boolean {
    return Boolean(this.localNodeId && nodeId === this.localNodeId);
  }

  listNodes(opts: { includePending?: boolean } = {}) {
    const includePending = opts.includePending ?? false;
    const list: Record<string, unknown>[] = [];
    let totalActive = 0;
    let onlineActive = 0;
    let pendingCount = 0;

    for (const [id, cfg] of this.nodes.entries()) {
      const source: NodeSource = cfg.source;
      const status: NodeStatus = cfg.status;
      const isPending = status === "pending";

      if (isPending) {
        pendingCount++;
        if (!includePending) continue;
      }

      if (cfg.type === "local") {
        totalActive++;
        onlineActive++;
        list.push({
          id,
          type: "local",
          source,
          status: "active",
          online: true,
          is_default: id === this.defaultNodeId,
          description: cfg.description,
          tags: cfg.tags,
          platform: process.platform,
          arch: process.arch,
          hostname: os.hostname(),
          node_version: process.version,
          default_shell: this.localDefaultShell,
          capabilities: [...DEFAULT_AGENT_CAPABILITIES],
        });
      } else if (cfg.type === "agent") {
        const conn = this.agentConnections.get(id);
        const online = Boolean(conn);
        if (!isPending) {
          totalActive++;
          if (online) onlineActive++;
        }
        const info = conn?.info || this.lastAgentInfo.get(id) || null;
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
          online,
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
        const online = probe ? probe.online : true;
        totalActive++;
        if (online) onlineActive++;
        list.push({
          id,
          type: "http",
          source,
          status: "active",
          online,
          is_default: id === this.defaultNodeId,
          description: cfg.description,
          tags: cfg.tags,
          url: cfg.url,
          last_checked_at: probe?.checkedAt || null,
          latency_ms: probe?.online ? probe.latencyMs : null,
          probe_error: probe && !probe.online ? probe.error : null,
          capabilities: [...DEFAULT_AGENT_CAPABILITIES],
        });
      } else if (cfg.type === "ssh") {
        const probe = this.probeStatus.get(id);
        const online = probe ? probe.online : true;
        totalActive++;
        if (online) onlineActive++;
        list.push({
          id,
          type: "ssh",
          source,
          status: "active",
          online,
          is_default: id === this.defaultNodeId,
          description: cfg.description,
          tags: cfg.tags,
          target: cfg.target,
          port: cfg.port || 22,
          last_checked_at: probe?.checkedAt || null,
          latency_ms: probe?.online ? probe.latencyMs : null,
          probe_error: probe && !probe.online ? probe.error : null,
          capabilities: ["shell_exec", "shell_session_reset", "read_image", "host_status"],
        });
      }
    }

    return {
      default_node: this.defaultNodeId,
      total: totalActive,
      online_count: onlineActive,
      pending_count: pendingCount,
      nodes: list,
    };
  }

  adminListNodes() {
    const listed = this.listNodes({ includePending: true });
    return {
      ok: true,
      default_node: listed.default_node,
      total_nodes: listed.total,
      online_nodes: listed.online_count,
      pending_nodes: listed.pending_count,
      max_dynamic_nodes: this.maxDynamicNodes,
      dynamic_count: this.dynamicNodes.size,
      features: this.getFeatures(),
      nodes: listed.nodes,
    };
  }

  createDynamicNode(payload: unknown): AdminActionResult {
    if (!this.dynamicStore) {
      return { ok: false, status: 403, error: "Dynamic node management is not enabled." };
    }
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
    const now = Date.now();
    const nodeToken = generateNodeToken();
    this.dynamicNodes.set(nodeId, {
      id: nodeId,
      type: "agent",
      status: "active",
      token_hash: sha256Hex(nodeToken),
      description,
      tags,
      capabilities,
      created_at: now,
      updated_at: now,
    });
    if (info && Object.keys(info).length > 0) {
      this.lastAgentInfo.set(nodeId, info as AgentMetadata);
    }
    this.rebuildMergedNodes();
    this.persistDynamicState();
    this.auditLogger?.write({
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

  approveNode(nodeId: string): AdminActionResult {
    if (!this.dynamicStore) {
      return { ok: false, status: 403, error: "Dynamic node management is not enabled." };
    }
    const cfg = this.nodes.get(nodeId);
    if (!cfg) {
      return { ok: false, status: 404, error: `Unknown node '${nodeId}'.` };
    }
    if (cfg.source === "static") {
      return { ok: false, status: 400, error: "Static nodes cannot be modified dynamically." };
    }
    const rec = this.dynamicNodes.get(nodeId);
    if (!rec) {
      return { ok: false, status: 404, error: `Unknown node '${nodeId}'.` };
    }
    if (rec.status === "pending") {
      rec.status = "active";
      rec.updated_at = Date.now();
      this.rebuildMergedNodes();
      this.persistDynamicState();
      this.auditLogger?.write({ event: "node_approved", node: nodeId });
    }
    return {
      ok: true,
      node_id: nodeId,
      status: "active",
      default_node: this.defaultNodeId,
    };
  }

  rotateNodeToken(nodeId: string): AdminActionResult {
    if (!this.dynamicStore) {
      return { ok: false, status: 403, error: "Dynamic node management is not enabled." };
    }
    const cfg = this.nodes.get(nodeId);
    if (!cfg) {
      return { ok: false, status: 404, error: `Unknown node '${nodeId}'.` };
    }
    if (cfg.source === "static") {
      return { ok: false, status: 400, error: "Static nodes cannot be modified dynamically." };
    }
    const rec = this.dynamicNodes.get(nodeId);
    if (!rec) {
      return { ok: false, status: 404, error: `Unknown node '${nodeId}'.` };
    }

    const newToken = generateNodeToken();
    rec.token_hash = sha256Hex(newToken);
    rec.updated_at = Date.now();
    this.rebuildMergedNodes();
    this.persistDynamicState();
    this.closeAgentConnection(nodeId);
    this.auditLogger?.write({ event: "node_token_rotated", node: nodeId });
    return {
      ok: true,
      node_id: nodeId,
      node_token: newToken,
    };
  }

  removeNode(nodeId: string): AdminActionResult {
    if (!this.dynamicStore) {
      return { ok: false, status: 403, error: "Dynamic node management is not enabled." };
    }
    const cfg = this.nodes.get(nodeId);
    if (!cfg) {
      return { ok: false, status: 404, error: `Unknown node '${nodeId}'.` };
    }
    if (cfg.source === "static") {
      return { ok: false, status: 400, error: "Static nodes cannot be modified dynamically." };
    }
    this.dynamicNodes.delete(nodeId);
    this.lastAgentInfo.delete(nodeId);
    if (this.persistedDefaultNodeId === nodeId) {
      this.persistedDefaultNodeId = null;
    }
    this.rebuildMergedNodes();
    this.persistDynamicState();
    this.closeAgentConnection(nodeId);
    this.auditLogger?.write({ event: "node_removed", node: nodeId });
    return {
      ok: true,
      node_id: nodeId,
      removed: true,
      default_node: this.defaultNodeId,
    };
  }

  setDefaultNode(nodeId: string): AdminActionResult {
    if (!this.dynamicStore) {
      return { ok: false, status: 403, error: "Dynamic node management is not enabled." };
    }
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
    this.persistedDefaultNodeId = nodeId;
    this.defaultNodeId = nodeId;
    this.persistDynamicState();
    this.auditLogger?.write({ event: "default_node_changed", node: nodeId });
    return {
      ok: true,
      default_node: nodeId,
    };
  }

  getSummary() {
    const info = this.listNodes();
    return {
      enabled: this.enabled,
      default_node: info.default_node,
      total_nodes: info.total,
      online_nodes: info.online_count,
      pending_nodes: info.pending_count,
      connected_agents: Array.from(this.agentConnections.keys()),
    };
  }

  private authenticateAgent(
    authHeader: string | undefined,
    requestedIdHeader: string | undefined,
  ):
    | { status: "ok"; id: string; cfg: MergedNodeConfig }
    | { status: "pending"; id: string }
    | { status: "unauthorized" } {
    const token = extractBearerToken(authHeader);
    if (!token) return { status: "unauthorized" };

    let presentedHash: string | null = null;
    const matchNode = (cfg: MergedNodeConfig): boolean => {
      if (cfg.type !== "agent") return false;
      if (cfg.source === "static") {
        return timingSafeEqualUtf8(token, cfg.token);
      }
      if (presentedHash === null) {
        presentedHash = sha256Hex(token);
      }
      return timingSafeEqualUtf8(presentedHash, cfg.token_hash);
    };

    const requestedId = requestedIdHeader?.trim() || null;
    if (requestedId) {
      const cfg = this.nodes.get(requestedId);
      if (cfg && matchNode(cfg)) {
        if (cfg.status === "pending") {
          return { status: "pending", id: cfg.id };
        }
        return { status: "ok", id: cfg.id, cfg };
      }
      return { status: "unauthorized" };
    }

    for (const cfg of this.nodes.values()) {
      if (matchNode(cfg)) {
        if (cfg.status === "pending") {
          return { status: "pending", id: cfg.id };
        }
        return { status: "ok", id: cfg.id, cfg };
      }
    }
    return { status: "unauthorized" };
  }

  createRoutes(): Hono {
    const app = new Hono();

    app.post("/agent/register", async (c) => {
      if (!this.enrollToken || !this.dynamicStore) {
        return c.json(
          { ok: false, error: "Dynamic host enrollment is not enabled on this hub." },
          403,
          NO_STORE,
        );
      }
      const presented = extractBearerToken(c.req.header("authorization"));
      if (!presented || !timingSafeEqualUtf8(presented, this.enrollToken)) {
        return c.json({ ok: false, error: "Unauthorized enrollment token." }, 401, NO_STORE);
      }

      const contentLength = Number(c.req.header("content-length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_ENROLL_BODY_BYTES) {
        return c.json({ ok: false, error: "Enrollment payload too large." }, 413, NO_STORE);
      }

      const rawText = await c.req.text();
      if (Buffer.byteLength(rawText, "utf8") > MAX_ENROLL_BODY_BYTES) {
        return c.json({ ok: false, error: "Enrollment payload too large." }, 413, NO_STORE);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body." }, 400, NO_STORE);
      }

      const validated = validateEnrollRequest(parsed);
      if (!validated.ok) {
        return c.json({ ok: false, error: validated.error }, validated.status as 400, NO_STORE);
      }

      const { nodeId, description, tags, capabilities, info } = validated.value;
      if (this.nodes.has(nodeId)) {
        return c.json(
          { ok: false, error: `Node '${nodeId}' is already registered.` },
          409,
          NO_STORE,
        );
      }
      if (this.dynamicNodes.size >= this.maxDynamicNodes) {
        return c.json(
          { ok: false, error: `Dynamic node limit reached (${this.maxDynamicNodes}).` },
          429,
          NO_STORE,
        );
      }

      const nodeToken = generateNodeToken();
      const tokenHash = sha256Hex(nodeToken);
      const status: NodeStatus = this.enrollAutoApprove ? "active" : "pending";
      const now = Date.now();

      const record: DynamicNodeRecord = {
        id: nodeId,
        type: "agent",
        status,
        token_hash: tokenHash,
        description,
        tags,
        capabilities,
        created_at: now,
        updated_at: now,
      };
      this.dynamicNodes.set(nodeId, record);
      if (Object.keys(info).length > 0) {
        this.lastAgentInfo.set(nodeId, info as AgentMetadata);
      }
      this.rebuildMergedNodes();
      this.persistDynamicState();

      this.auditLogger?.write({
        event: "node_registered",
        node: nodeId,
        status,
        platform: typeof info.platform === "string" ? info.platform : null,
        hostname: typeof info.hostname === "string" ? info.hostname : null,
      });

      return c.json(
        {
          ok: true,
          node_id: nodeId,
          node_token: nodeToken,
          status,
          transport: "sse",
        },
        201,
        NO_STORE,
      );
    });

    app.get("/agent/stream", (c) => {
      const auth = this.authenticateAgent(c.req.header("authorization"), c.req.header("x-node-id"));
      if (auth.status === "pending") {
        return c.text("Agent node is pending approval", 403);
      }
      if (auth.status !== "ok") {
        return c.text("Unauthorized agent", 401);
      }
      const cfg = auth.cfg;

      let info: AgentMetadata = {};
      const rawInfo = c.req.header("x-node-info");
      if (rawInfo) {
        try {
          info = JSON.parse(Buffer.from(rawInfo, "base64").toString("utf8")) as AgentMetadata;
        } catch {
          // ignore malformed metadata
        }
      }

      c.header("X-Accel-Buffering", "no");

      return streamSSE(c, async (stream) => {
        const prev = this.agentConnections.get(cfg.id);
        if (prev) {
          prev.close();
        }

        let closed = false;
        let resolveDone: (() => void) | null = null;
        const donePromise = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });

        const close = () => {
          if (closed) return;
          closed = true;
          resolveDone?.();
        };

        const conn: AgentConnection = {
          info,
          connectedAt: Date.now(),
          sendCall: async (msg) => {
            if (closed) {
              throw new Error(`Agent node '${cfg.id}' stream is closed`);
            }
            await stream.writeSSE({
              event: "call",
              data: JSON.stringify(msg),
            });
          },
          close,
        };

        this.agentConnections.set(cfg.id, conn);
        if (Object.keys(info).length > 0) {
          this.lastAgentInfo.set(cfg.id, info);
          if (cfg.source === "dynamic") {
            try {
              this.persistDynamicState();
            } catch {
              // ignore non-fatal info cache persistence error
            }
          }
        }

        this.auditLogger?.write({
          event: "agent_connected",
          node: cfg.id,
          platform: info.platform ?? null,
          hostname: info.hostname ?? null,
        });

        await stream.writeSSE({
          event: "ready",
          data: JSON.stringify({ node_id: cfg.id }),
        });

        const heartbeat = setInterval(() => {
          if (closed) return;
          stream.write(": ping\n\n").catch(() => {
            close();
          });
        }, AGENT_HEARTBEAT_MS);
        heartbeat.unref?.();

        stream.onAbort(() => {
          close();
        });

        try {
          await donePromise;
        } finally {
          clearInterval(heartbeat);
          if (this.agentConnections.get(cfg.id) === conn) {
            this.agentConnections.delete(cfg.id);
            this.liveStates.delete(cfg.id);
            this.auditLogger?.write({ event: "agent_disconnected", node: cfg.id });
            for (const [reqId, pending] of this.pendingAgentCalls.entries()) {
              if (pending.nodeId === cfg.id) {
                clearTimeout(pending.timer);
                this.pendingAgentCalls.delete(reqId);
                pending.reject(
                  new Error(`Agent node '${cfg.id}' disconnected while executing tool`),
                );
              }
            }
          }
        }
      });
    });

    app.post("/agent/result", async (c) => {
      const auth = this.authenticateAgent(c.req.header("authorization"), c.req.header("x-node-id"));
      if (auth.status === "pending") {
        return c.text("Agent node is pending approval", 403);
      }
      if (auth.status !== "ok") {
        return c.text("Unauthorized agent", 401);
      }
      const cfg = auth.cfg;

      let payload: { req_id?: string; ok?: boolean; mcpResult?: CallToolResult; error?: string };
      try {
        payload = await c.req.json();
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }

      const reqId = payload.req_id;
      const pending = reqId ? this.pendingAgentCalls.get(reqId) : undefined;
      if (!reqId || !pending || pending.nodeId !== cfg.id) {
        return c.json({ ok: false, error: "Unknown or expired req_id" }, 404);
      }

      clearTimeout(pending.timer);
      this.pendingAgentCalls.delete(reqId);
      pending.resolve(payload);
      return c.json({ ok: true });
    });

    app.post("/agent/state", async (c) => {
      const auth = this.authenticateAgent(c.req.header("authorization"), c.req.header("x-node-id"));
      if (auth.status === "pending") {
        return c.text("Agent node is pending approval", 403);
      }
      if (auth.status !== "ok") {
        return c.text("Unauthorized agent", 401);
      }
      const cfg = auth.cfg;

      const contentLength = Number(c.req.header("content-length"));
      if (Number.isFinite(contentLength) && contentLength > 64 * 1024) {
        return c.json({ ok: false, error: "State payload too large" }, 413, NO_STORE);
      }

      let rawText: string;
      try {
        rawText = await c.req.text();
      } catch {
        return c.json({ ok: false, error: "Invalid body" }, 400, NO_STORE);
      }
      if (Buffer.byteLength(rawText, "utf8") > 64 * 1024) {
        return c.json({ ok: false, error: "State payload too large" }, 413, NO_STORE);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400, NO_STORE);
      }

      this.liveStates.set(cfg.id, normalizeNodeLiveState(parsed, Date.now()));
      return c.json({ ok: true }, 200, NO_STORE);
    });

    return app;
  }

  async dispatch(
    nodeId: string,
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<CallToolResult> {
    const cfg = this.nodes.get(nodeId);
    if (!cfg) {
      throw new Error(`Unknown node: ${nodeId}`);
    }
    if (cfg.status === "pending") {
      throw new Error(`Node '${nodeId}' is pending approval.`);
    }
    if (cfg.type === "agent") {
      return this.dispatchAgent(cfg.id, toolName, args);
    }
    if (cfg.type === "http") {
      return this.httpExecutor.executeTool(cfg, toolName, args);
    }
    if (cfg.type === "ssh") {
      return this.sshExecutor.executeTool(cfg, toolName, args);
    }
    throw new Error(`Cannot dispatch remotely to node type: ${cfg.type}`);
  }

  private dispatchAgent(
    nodeId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const conn = this.agentConnections.get(nodeId);
    if (!conn) {
      return Promise.reject(new Error(`Agent node '${nodeId}' is currently offline.`));
    }

    const reqId = `req_${crypto.randomBytes(8).toString("hex")}`;
    const timeoutMs = Math.max(
      DEFAULT_DISPATCH_TIMEOUT_MS,
      (Number(args.timeout_ms) || 30_000) + 15_000,
    );

    return new Promise<CallToolResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAgentCalls.delete(reqId);
        reject(new Error(`Timed out waiting for agent node '${nodeId}' (${timeoutMs}ms)`));
      }, timeoutMs);

      this.pendingAgentCalls.set(reqId, {
        nodeId,
        timer,
        resolve: (payload) => {
          if (payload.error) {
            resolve({
              isError: true,
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ ok: false, node: nodeId, error: payload.error }, null, 2),
                },
              ],
            });
            return;
          }
          resolve(
            payload.mcpResult ?? {
              isError: false,
              content: [{ type: "text", text: JSON.stringify({ ok: true, node: nodeId }) }],
            },
          );
        },
        reject,
      });

      conn.sendCall({ req_id: reqId, tool: toolName, args }).catch((err: unknown) => {
        clearTimeout(timer);
        this.pendingAgentCalls.delete(reqId);
        const msg = err instanceof Error ? err.message : String(err);
        reject(new Error(`Failed to send call to agent node '${nodeId}': ${msg}`));
      });
    });
  }

  async probeNode(id: string): Promise<NodeProbeStatus | null> {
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

  async probeAllRemoteNodes(): Promise<void> {
    const ids: string[] = [];
    for (const [id, cfg] of this.nodes.entries()) {
      if (cfg.type === "ssh" || cfg.type === "http") {
        ids.push(id);
      }
    }
    if (ids.length === 0) return;
    await Promise.allSettled(ids.map((id) => this.probeNode(id)));
  }

  startHealthProbes(): void {
    if (!this.enabled || this.probeTimer || !(this.probeIntervalMs > 0)) return;
    void this.probeAllRemoteNodes();
    this.probeTimer = setInterval(() => {
      void this.probeAllRemoteNodes();
    }, this.probeIntervalMs);
    this.probeTimer.unref();
  }

  stopHealthProbes(): void {
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
  }

  async cleanupAll(): Promise<void> {
    this.stopHealthProbes();
    for (const conn of this.agentConnections.values()) {
      conn.close();
    }
    this.agentConnections.clear();
    for (const pending of this.pendingAgentCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Hub shutting down"));
    }
    this.pendingAgentCalls.clear();
    await this.httpExecutor.closeAll();
  }
}
