#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  AGENT_CLOSE_CODE_REVOKED,
  DEFAULT_AGENT_CAPABILITIES,
  type EnrollRequestPayload,
  type NodeStatus,
  normalizeNodeId,
} from "../hub/enroll-core.js";
import { AuditLogger } from "../infra/audit.js";
import { loadConfig } from "../infra/config.js";
import { createLocalToolExecutor } from "../mcp/server.js";
import { UpstreamMcpManager } from "../mcp/upstream/manager.js";
import { JsReplRuntime } from "../runtime/js-repl.js";
import type { NodeLiveState } from "../runtime/live-state.js";
import { ShellRuntime } from "../runtime/shell.js";
import { hydrateProcessEnvFromUserShell, type ShellEnvStatus } from "../runtime/shell-env.js";

function parseSseBlock(block: string): { event: string; data: string } | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

export function toWebSocketUrl(baseUrl: string): string {
  if (/^wss?:\/\//i.test(baseUrl)) {
    return baseUrl.endsWith("/agent/ws") ? baseUrl : `${baseUrl}/agent/ws`;
  }
  const wsBase = baseUrl.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
  return `${wsBase}/agent/ws`;
}

export function toHttpBaseUrl(baseUrl: string): string {
  return baseUrl
    .replace(/^ws:\/\//i, "http://")
    .replace(/^wss:\/\//i, "https://")
    .replace(/\/agent\/ws$/, "");
}

export type AgentTransportMode = "auto" | "ws" | "sse";

// ---------------------------------------------------------------------------
// Credential store (zero-config enrollment persistence)
// ---------------------------------------------------------------------------

export const AGENT_CREDENTIALS_FILE_NAME = "agent-credentials.json";
const CREDENTIALS_FILE_VERSION = 1;
const ENROLL_TIMEOUT_MS = 30_000;

export interface StoredAgentCredential {
  /** Normalized httpBaseUrl (no trailing slash, no /mcp, no /agent/ws). */
  hubUrl: string;
  nodeId: string;
  nodeToken: string;
  status: NodeStatus;
  transport?: "ws" | "sse";
  /** ISO timestamp. */
  registeredAt: string;
}

interface AgentCredentialsFile {
  version: number;
  entries: StoredAgentCredential[];
}

export function defaultAgentCredentialsPath(stateDir: string): string {
  return path.join(stateDir, AGENT_CREDENTIALS_FILE_NAME);
}

/**
 * Normalize a hub URL (http/https/ws/wss, optionally with `/mcp` or `/agent/ws`) into the
 * canonical HTTP base URL used as the credential-store key.
 */
export function normalizeHubKey(rawUrl: string): string {
  let s = String(rawUrl ?? "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/mcp$/i, "");
  s = toHttpBaseUrl(s).replace(/\/+$/, "");
  try {
    const u = new URL(s);
    if (u.protocol === "http:" || u.protocol === "https:") {
      // Lowercases scheme/host and drops default ports; keep path without trailing slash.
      return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
    }
  } catch {
    // fall through to the string-normalized form
  }
  return s;
}

function normalizeStatus(raw: unknown): NodeStatus {
  return raw === "pending" ? "pending" : "active";
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function readCredentialEntries(filePath: string): StoredAgentCredential[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  if (!raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const entries =
    parsed && typeof parsed === "object" && Array.isArray((parsed as AgentCredentialsFile).entries)
      ? (parsed as AgentCredentialsFile).entries
      : [];
  const out: StoredAgentCredential[] = [];
  for (const e of entries as unknown[]) {
    if (!e || typeof e !== "object") continue;
    const rec = e as Record<string, unknown>;
    if (!isNonEmptyString(rec.hubUrl) || !isNonEmptyString(rec.nodeId)) continue;
    if (!isNonEmptyString(rec.nodeToken)) continue;
    const transportHint =
      rec.transport === "sse" || rec.transport === "ws" ? rec.transport : undefined;
    out.push({
      hubUrl: rec.hubUrl,
      nodeId: rec.nodeId,
      nodeToken: rec.nodeToken,
      status: normalizeStatus(rec.status),
      ...(transportHint ? { transport: transportHint } : {}),
      registeredAt: typeof rec.registeredAt === "string" ? rec.registeredAt : "",
    });
  }
  return out;
}

/**
 * Load the stored credential for `hubUrl` (and `preferredNodeId`, when given).
 * Returns `null` when the file is missing, empty, corrupt, or has no matching entry.
 * When several nodes are stored for the same hub and no node ID is preferred, the most
 * recently registered one wins.
 */
export function loadAgentCredential(
  filePath: string,
  hubUrl: string,
  preferredNodeId?: string,
): StoredAgentCredential | null {
  const key = normalizeHubKey(hubUrl);
  const wantedId = preferredNodeId?.trim().toLowerCase() || "";
  const matches = readCredentialEntries(filePath).filter(
    (e) =>
      normalizeHubKey(e.hubUrl) === key &&
      (!wantedId || e.nodeId.trim().toLowerCase() === wantedId),
  );
  if (matches.length === 0) return null;
  let best = matches[0] as StoredAgentCredential;
  for (const m of matches) {
    if ((Date.parse(m.registeredAt) || 0) > (Date.parse(best.registeredAt) || 0)) best = m;
  }
  return { ...best };
}

/**
 * Upsert `cred` (keyed by normalized hub URL + node ID) into the credentials file, preserving
 * all other entries. Written atomically (temp file + rename) with mode `0600`.
 */
export function saveAgentCredential(filePath: string, cred: StoredAgentCredential): void {
  const dir = path.dirname(filePath);
  const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created && process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // best effort
    }
  }

  const key = normalizeHubKey(cred.hubUrl);
  const entry: StoredAgentCredential = {
    hubUrl: key,
    nodeId: cred.nodeId.trim().toLowerCase(),
    nodeToken: cred.nodeToken,
    status: normalizeStatus(cred.status),
    registeredAt: cred.registeredAt || new Date().toISOString(),
  };
  const entries = readCredentialEntries(filePath);
  const idx = entries.findIndex(
    (e) => normalizeHubKey(e.hubUrl) === key && e.nodeId.trim().toLowerCase() === entry.nodeId,
  );
  if (idx >= 0) entries[idx] = entry;
  else entries.push(entry);

  const data: AgentCredentialsFile = { version: CREDENTIALS_FILE_VERSION, entries };
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Flip a stored `pending` credential to `active` (e.g. once the hub accepts the connection).
 * Returns `true` when the file was updated.
 */
export function markAgentCredentialActive(
  filePath: string,
  hubUrl: string,
  nodeId: string,
): boolean {
  const existing = loadAgentCredential(filePath, hubUrl, nodeId);
  if (!existing || existing.status === "active") return false;
  saveAgentCredential(filePath, { ...existing, status: "active" });
  return true;
}

// ---------------------------------------------------------------------------
// Credential resolution / auto-enrollment
// ---------------------------------------------------------------------------

export type AgentCredentialSource = "explicit" | "stored" | "enrolled";

export interface ResolveAgentCredentialsOptions {
  hubUrl: string;
  nodeToken?: string;
  enrollToken?: string;
  nodeId?: string;
  credentialsPath?: string;
  description?: string;
  tags?: string[];
  defaultShell?: string;
  hostname?: string;
  info?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}

export interface ResolvedAgentCredentials {
  /** May be `undefined` only for `source: "explicit"` without an explicit node ID. */
  nodeId: string | undefined;
  nodeToken: string;
  status: NodeStatus;
  transport?: "ws" | "sse";
  enrolled: boolean;
  source: AgentCredentialSource;
}

function safeUsername(): string | null {
  try {
    return os.userInfo().username;
  } catch {
    return null;
  }
}

export function buildAgentInfo(
  defaultShell?: string | null,
  hostname: string = os.hostname(),
): Record<string, unknown> {
  return {
    platform: process.platform,
    arch: process.arch,
    hostname,
    user: safeUsername(),
    home: os.homedir(),
    node_version: process.version,
    default_shell: defaultShell || null,
    capabilities: [...DEFAULT_AGENT_CAPABILITIES],
  };
}

function describeEnrollFailure(status: number, serverError: string, nodeId: string): string {
  const detail = serverError ? ` Server said: ${serverError}` : "";
  switch (status) {
    case 401:
      return `Enrollment rejected (HTTP 401): invalid enrollment token. Check that --enroll / HOST_REPL_ENROLL_TOKEN matches the hub's ENROLL_TOKEN.${detail}`;
    case 403:
      return `Enrollment rejected (HTTP 403): dynamic host enrollment is disabled on this hub (ENROLL_TOKEN is not configured). Enable it on the hub or use a static HOST_REPL_NODE_TOKEN.${detail}`;
    case 409:
      return `Enrollment conflict (HTTP 409): node_id '${nodeId || "(hostname)"}' is already registered on this hub. Pick a unique name with --node-id <unique-name>, remove the old node from the Hub dashboard, or pass HOST_REPL_NODE_TOKEN for the existing node.${detail}`;
    case 429:
      return `Enrollment rejected (HTTP 429): the hub reached its dynamic node limit (MAX_DYNAMIC_NODES). Remove unused nodes from the Hub dashboard or raise the limit.${detail}`;
    default:
      return `Enrollment failed (HTTP ${status}): ${serverError || "unexpected response from hub"}`;
  }
}

/**
 * Resolve the node credential to connect with, auto-enrolling via `POST /agent/register` when needed.
 *
 * Precedence: explicit `nodeToken` → stored credential → `enrollToken` enrollment → error.
 */
export async function resolveOrEnrollAgentCredentials(
  opts: ResolveAgentCredentialsOptions,
): Promise<ResolvedAgentCredentials> {
  const explicitToken = opts.nodeToken?.trim() || "";
  if (explicitToken) {
    return {
      nodeId: opts.nodeId,
      nodeToken: explicitToken,
      status: "active",
      enrolled: false,
      source: "explicit",
    };
  }

  if (!opts.hubUrl?.trim()) {
    throw new Error("Hub URL is required (--connect <url> or HOST_REPL_HUB_URL).");
  }
  const httpBaseUrl = normalizeHubKey(opts.hubUrl);
  const explicitNodeId = opts.nodeId?.trim().toLowerCase() || "";

  if (opts.credentialsPath) {
    const stored = loadAgentCredential(opts.credentialsPath, httpBaseUrl, explicitNodeId);
    if (stored) {
      return {
        nodeId: stored.nodeId,
        nodeToken: stored.nodeToken,
        status: stored.status,
        ...(stored.transport ? { transport: stored.transport } : {}),
        enrolled: false,
        source: "stored",
      };
    }
  }

  const enrollToken = opts.enrollToken?.trim() || "";
  if (!enrollToken) {
    throw new Error(
      "Node token is required (HOST_REPL_NODE_TOKEN), or provide --enroll / HOST_REPL_ENROLL_TOKEN to auto-register.",
    );
  }

  const hostname = opts.hostname ?? os.hostname();
  const requestedNodeId = explicitNodeId || normalizeNodeId(hostname);
  const cleanedTags = opts.tags?.map((t) => t.trim()).filter((t) => t.length > 0);
  const info = { ...buildAgentInfo(opts.defaultShell, hostname), ...(opts.info ?? {}) };
  const payload: EnrollRequestPayload = {
    ...(requestedNodeId ? { node_id: requestedNodeId } : {}),
    hostname,
    ...(opts.description?.trim() ? { description: opts.description.trim() } : {}),
    ...(cleanedTags && cleanedTags.length > 0 ? { tags: cleanedTags } : {}),
    capabilities: [...DEFAULT_AGENT_CAPABILITIES],
    info,
  };

  const fetchImpl = opts.fetchImpl ?? fetch;
  const registerUrl = `${httpBaseUrl}/agent/register`;
  let res: Response;
  try {
    res = await fetchImpl(registerUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${enrollToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(ENROLL_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(
      `Enrollment request to ${registerUrl} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const text = await res.text().catch(() => "");
  let body: Record<string, unknown> | null = null;
  try {
    const parsed = text ? (JSON.parse(text) as unknown) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = null;
  }

  if (res.status !== 200 && res.status !== 201) {
    const serverError =
      typeof body?.error === "string"
        ? body.error
        : text.trim().slice(0, 300) || res.statusText || "";
    throw new Error(describeEnrollFailure(res.status, serverError, requestedNodeId));
  }

  if (
    !body ||
    body.ok === false ||
    !isNonEmptyString(body.node_id) ||
    !isNonEmptyString(body.node_token)
  ) {
    const serverError = typeof body?.error === "string" ? ` (${body.error})` : "";
    throw new Error(
      `Enrollment failed: malformed response from ${registerUrl} (HTTP ${res.status})${serverError}; expected JSON with non-empty 'node_id' and 'node_token'.`,
    );
  }

  const nodeId = body.node_id.trim();
  const nodeToken = body.node_token.trim();
  const status = normalizeStatus(body.status);
  const transportHint =
    body.transport === "sse" || body.transport === "ws" ? body.transport : undefined;

  if (opts.credentialsPath) {
    saveAgentCredential(opts.credentialsPath, {
      hubUrl: httpBaseUrl,
      nodeId,
      nodeToken,
      status,
      ...(transportHint ? { transport: transportHint } : {}),
      registeredAt: new Date().toISOString(),
    });
  }

  return {
    nodeId,
    nodeToken,
    status,
    ...(transportHint ? { transport: transportHint } : {}),
    enrolled: true,
    source: "enrolled",
  };
}

// ---------------------------------------------------------------------------
// Agent client
// ---------------------------------------------------------------------------

export const PENDING_RETRY_MS = 5_000;
export const REVOKED_RETRY_MS = 15_000;
const DEFAULT_MAX_BACKOFF_MS = 15_000;
const SLOW_MAX_BACKOFF_MS = 30_000;

export interface AgentClientOptions {
  hubUrl: string;
  nodeToken: string;
  nodeId?: string;
  callTool: (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;
  defaultShell?: string;
  readTimeoutMs?: number;
  wsPingMs?: number;
  transport?: AgentTransportMode | string;
  signal?: AbortSignal;
  onReady?: (nodeId: string) => void;
  /**
   * Credential status known before connecting. When `"pending"`, the agent waits for dashboard
   * approval with gentle backoff (no SSE fallback, no re-registration).
   */
  initialStatus?: NodeStatus;
  /** Fired once, on the first `ready` from the hub (i.e. the node is accepted/active). */
  onStatusActive?: (nodeId: string) => void;
  /** Initial retry delay while awaiting approval (default 5_000 ms, capped at 30_000 ms). */
  pendingRetryMs?: number;
  /** Retry delay after a revoked/rotated close (4003) (default 15_000 ms, capped at 30_000 ms). */
  revokedRetryMs?: number;
  /** Optional snapshot provider for active PTY/background jobs and JS REPL sessions. */
  getLiveState?: () => NodeLiveState;
  /** Subscribe to runtime live state changes; returns an unsubscribe function. */
  subscribeLiveState?: (cb: () => void) => () => void;
}

interface NodeWebSocket extends WebSocket {
  close(code?: number, reason?: string): void;
}

interface NodeWebSocketCtor {
  readonly OPEN: number;
  new (url: string, options?: { headers?: Record<string, string> }): NodeWebSocket;
}

interface WsOutcome {
  opened: boolean;
  code?: number;
  reason?: string;
  error?: unknown;
}

function extractWsErrorStatus(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const rec = err as { status?: unknown; statusCode?: unknown; message?: unknown };
  if (typeof rec.status === "number") return rec.status;
  if (typeof rec.statusCode === "number") return rec.statusCode;
  if (typeof rec.message === "string") {
    const match = rec.message.match(/\b(?:HTTP|status(?:\s+code)?)\s*:?\s*(401|403|404)\b/i);
    if (match?.[1]) return Number(match[1]);
  }
  return null;
}

export async function runAgentClient(opts: AgentClientOptions): Promise<void> {
  if (!opts.hubUrl) {
    throw new Error("Hub URL is required (--connect <url> or HOST_REPL_HUB_URL).");
  }
  if (!opts.nodeToken) {
    throw new Error("Node token is required (HOST_REPL_NODE_TOKEN).");
  }

  const normalizedUrl = opts.hubUrl.replace(/\/+$/, "").replace(/\/mcp$/, "");
  const explicitWsUrl = /^wss?:\/\//i.test(normalizedUrl);
  const mode = explicitWsUrl
    ? "ws"
    : String(opts.transport || process.env.HOST_REPL_AGENT_TRANSPORT || "auto").toLowerCase();
  const wsUrl = toWebSocketUrl(normalizedUrl);
  const httpBaseUrl = toHttpBaseUrl(normalizedUrl);

  const readTimeoutMs = Math.max(
    15_000,
    opts.readTimeoutMs ?? Number(process.env.HOST_REPL_READ_TIMEOUT_MS || 65_000),
  );
  const wsPingMs = Math.max(
    5_000,
    opts.wsPingMs ?? Number(process.env.HOST_REPL_WS_PING_MS || 30_000),
  );
  let stopped = Boolean(opts.signal?.aborted);
  let activeAbort: AbortController | null = null;
  let activeWs: NodeWebSocket | null = null;
  const pendingRetryMs = Math.max(1, opts.pendingRetryMs ?? PENDING_RETRY_MS);
  const revokedRetryMs = Math.max(1, opts.revokedRetryMs ?? REVOKED_RETRY_MS);
  const slowMaxBackoffMs = Math.max(SLOW_MAX_BACKOFF_MS, pendingRetryMs, revokedRetryMs);
  let awaitingApproval = opts.initialStatus === "pending";
  let revoked = false;
  let activeNotified = false;
  let stateConnected = false;
  let stateUnsupported = false;
  let lastSentStateJson = "";
  let stateTimer: NodeJS.Timeout | null = null;

  const pushLiveStateNow = async () => {
    if (!opts.getLiveState || !stateConnected || stateUnsupported || stopped) return;
    let state: NodeLiveState;
    let stateKey: string;
    try {
      state = opts.getLiveState();
      stateKey = JSON.stringify(state);
    } catch {
      return;
    }
    if (stateKey === lastSentStateJson) return;
    lastSentStateJson = stateKey;
    const payloadJson = JSON.stringify({ ...state, sent_at: Date.now() });
    const headers: Record<string, string> = {
      Authorization: `Bearer ${opts.nodeToken}`,
      "Content-Type": "application/json",
    };
    if (opts.nodeId) headers["X-Node-Id"] = opts.nodeId;
    try {
      const res = await fetch(`${httpBaseUrl}/agent/state`, {
        method: "POST",
        headers,
        body: payloadJson,
      });
      if (res.status === 404) {
        stateUnsupported = true;
      } else if (!res.ok) {
        lastSentStateJson = "";
      }
    } catch {
      lastSentStateJson = "";
    }
  };

  const scheduleStatePush = (immediate = false) => {
    if (!opts.getLiveState || !stateConnected || stateUnsupported || stopped) return;
    if (immediate) {
      if (stateTimer) {
        clearTimeout(stateTimer);
        stateTimer = null;
      }
      void pushLiveStateNow();
      return;
    }
    if (stateTimer) return;
    stateTimer = setTimeout(() => {
      stateTimer = null;
      void pushLiveStateNow();
    }, 800);
    stateTimer.unref?.();
  };

  const unsubscribeLiveState = opts.subscribeLiveState?.(() => {
    scheduleStatePush(false);
  });
  let backoffMs = awaitingApproval ? pendingRetryMs : 1000;
  let preferSseFallback = false;
  const nodeLabel = opts.nodeId ? `'${opts.nodeId}'` : "(unnamed)";
  let wakeSleep: (() => void) | null = null;

  opts.signal?.addEventListener("abort", () => {
    stopped = true;
    stateConnected = false;
    if (stateTimer) {
      clearTimeout(stateTimer);
      stateTimer = null;
    }
    unsubscribeLiveState?.();
    activeAbort?.abort();
    wakeSleep?.();
    if (activeWs) {
      try {
        activeWs.close(1000, "Agent shutting down");
      } catch {
        // ignore
      }
    }
  });

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (stopped) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        wakeSleep = null;
        resolve();
      }, ms);
      wakeSleep = () => {
        clearTimeout(timer);
        wakeSleep = null;
        resolve();
      };
    });

  const handleReady = (nodeId: string) => {
    opts.onReady?.(nodeId);
    revoked = false;
    if (awaitingApproval) {
      awaitingApproval = false;
      backoffMs = 1000;
      console.log(`[host-repl-agent] node '${nodeId}' approved by hub; now active`);
    }
    stateConnected = true;
    lastSentStateJson = "";
    scheduleStatePush(true);
    if (!activeNotified) {
      activeNotified = true;
      try {
        opts.onStatusActive?.(nodeId);
      } catch (err) {
        console.error(
          `[host-repl-agent] onStatusActive handler failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };

  const buildHeaders = (extra: Record<string, string> = {}): Record<string, string> => {
    const info = buildAgentInfo(opts.defaultShell);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${opts.nodeToken}`,
      "X-Node-Info": Buffer.from(JSON.stringify(info), "utf8").toString("base64"),
      ...extra,
    };
    if (opts.nodeId) {
      headers["X-Node-Id"] = opts.nodeId;
    }
    return headers;
  };

  const executeToolCall = async (callMsg: {
    req_id: string;
    tool: string;
    args?: Record<string, unknown>;
  }): Promise<{ req_id: string; ok: boolean; mcpResult?: CallToolResult; error?: string }> => {
    try {
      const mcpResult = await opts.callTool(callMsg.tool, callMsg.args || {});
      return { req_id: callMsg.req_id, ok: true, mcpResult };
    } catch (err) {
      return {
        req_id: callMsg.req_id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const handleSseCall = async (callMsg: {
    req_id: string;
    tool: string;
    args?: Record<string, unknown>;
  }) => {
    const body = await executeToolCall(callMsg);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${opts.nodeToken}`,
      "Content-Type": "application/json",
    };
    if (opts.nodeId) headers["X-Node-Id"] = opts.nodeId;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(`${httpBaseUrl}/agent/result`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        if (res.ok || res.status === 404 || res.status === 401) break;
        throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        if (attempt === 3) {
          console.error(
            `[host-repl-agent] failed to post result for ${callMsg.req_id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        } else {
          await new Promise((r) => setTimeout(r, attempt * 300));
        }
      }
    }
  };

  const connectWebSocketOnce = (): Promise<WsOutcome> =>
    new Promise((resolve) => {
      const WsCtor = (globalThis as unknown as { WebSocket?: NodeWebSocketCtor }).WebSocket;
      if (typeof WsCtor !== "function") {
        resolve({
          opened: false,
          error: new Error("Global WebSocket is not available in this Node.js runtime"),
        });
        return;
      }

      let opened = false;
      let settled = false;
      let lastError: unknown = null;
      let pingTimer: NodeJS.Timeout | null = null;
      let idleTimer: NodeJS.Timeout | null = null;

      let ws: NodeWebSocket;
      try {
        ws = new WsCtor(wsUrl, {
          headers: buildHeaders(),
        });
      } catch (err) {
        resolve({ opened: false, error: err });
        return;
      }
      activeWs = ws;

      const clearTimers = () => {
        if (pingTimer) clearInterval(pingTimer);
        if (idleTimer) clearTimeout(idleTimer);
        pingTimer = null;
        idleTimer = null;
      };

      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          try {
            ws.close(4001, "Idle timeout");
          } catch {
            // ignore
          }
        }, readTimeoutMs);
        idleTimer.unref?.();
      };

      const finish = (result: WsOutcome) => {
        if (settled) return;
        stateConnected = false;
        settled = true;
        clearTimers();
        if (activeWs === ws) activeWs = null;
        resolve(result);
      };

      ws.addEventListener("open", () => {
        opened = true;
        revoked = false;
        backoffMs = 1000;
        resetIdleTimer();
        pingTimer = setInterval(() => {
          if (ws.readyState !== WsCtor.OPEN) return;
          try {
            ws.send("ping");
          } catch {
            // ignore
          }
        }, wsPingMs);
        pingTimer.unref?.();
      });

      ws.addEventListener("message", async (evt) => {
        resetIdleTimer();
        const data = typeof evt.data === "string" ? evt.data : String(evt.data);
        if (data === "pong") return;

        let msg: {
          type?: string;
          node_id?: string;
          req_id?: string;
          tool?: string;
          args?: Record<string, unknown>;
        };
        try {
          msg = JSON.parse(data) as typeof msg;
        } catch {
          return;
        }

        if (msg.type === "ready" && msg.node_id) {
          handleReady(msg.node_id);
          console.log(`[host-repl-agent] connected via WebSocket as node '${msg.node_id}'`);
        } else if (msg.type === "call" && msg.req_id && msg.tool) {
          const result = await executeToolCall({
            req_id: msg.req_id,
            tool: msg.tool,
            args: msg.args,
          });
          if (ws.readyState === WsCtor.OPEN) {
            try {
              ws.send(JSON.stringify({ type: "result", ...result }));
            } catch (err) {
              console.error(
                `[host-repl-agent] failed to send WS result for ${msg.req_id}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
      });

      ws.addEventListener("error", (evt) => {
        const errEvt = evt as { error?: unknown; message?: string };
        lastError = errEvt.error || new Error(errEvt.message || "WebSocket connection failed");
        if (!opened) {
          finish({ opened: false, error: lastError });
        }
      });

      ws.addEventListener("close", (evt) => {
        finish({
          opened,
          code: evt.code,
          reason: evt.reason,
          error: lastError,
        });
      });
    });

  const connectSseOnce = async (): Promise<void> => {
    activeAbort = new AbortController();
    const res = await fetch(`${httpBaseUrl}/agent/stream`, {
      method: "GET",
      headers: buildHeaders({ Accept: "text/event-stream" }),
      signal: activeAbort.signal,
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      const err = new Error(`HTTP ${res.status}: ${txt.trim() || res.statusText}`) as Error & {
        httpStatus?: number;
      };
      err.httpStatus = res.status;
      throw err;
    }
    if (!res.body) {
      throw new Error("Empty response stream from hub");
    }

    if (mode === "auto") {
      preferSseFallback = true;
    }
    backoffMs = 1000;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    let idleTimer: NodeJS.Timeout | null = null;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        activeAbort?.abort();
      }, readTimeoutMs);
      idleTimer.unref?.();
    };
    resetIdleTimer();

    try {
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        resetIdleTimer();
        buffer += decoder.decode(value, { stream: true });

        for (
          let sepIdx = buffer.search(/\r?\n\r?\n/);
          sepIdx !== -1;
          sepIdx = buffer.search(/\r?\n\r?\n/)
        ) {
          const block = buffer.slice(0, sepIdx);
          const sepMatch = buffer.slice(sepIdx).match(/^\r?\n\r?\n/);
          buffer = buffer.slice(sepIdx + (sepMatch ? sepMatch[0].length : 2));

          const parsed = parseSseBlock(block);
          if (!parsed) continue;
          if (parsed.event === "ready") {
            const info = JSON.parse(parsed.data) as { node_id: string };
            handleReady(info.node_id);
            console.log(`[host-repl-agent] connected as node '${info.node_id}'`);
          } else if (parsed.event === "call") {
            const callMsg = JSON.parse(parsed.data) as {
              req_id: string;
              tool: string;
              args?: Record<string, unknown>;
            };
            void handleSseCall(callMsg);
          }
        }
      }
    } finally {
      stateConnected = false;
      if (idleTimer) clearTimeout(idleTimer);
    }
  };

  const fmtSeconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;

  while (!stopped) {
    try {
      const tryWs = mode === "ws" || (mode === "auto" && !preferSseFallback);
      if (tryWs) {
        const wsOutcome = await connectWebSocketOnce();
        if (stopped) break;
        const wsStatus = !wsOutcome.opened ? extractWsErrorStatus(wsOutcome.error) : null;
        if (wsOutcome.code === AGENT_CLOSE_CODE_REVOKED) {
          // The hub revoked or rotated this node's token (or deleted the node). Back off hard.
          backoffMs = revoked
            ? Math.min(slowMaxBackoffMs, Math.max(backoffMs, revokedRetryMs))
            : revokedRetryMs;
          revoked = true;
          preferSseFallback = false;
          console.warn(
            `[host-repl-agent] hub closed the connection for node ${nodeLabel}: the node token was revoked or rotated (close code ${AGENT_CLOSE_CODE_REVOKED}). ` +
              "If the token was rotated, update HOST_REPL_NODE_TOKEN (or the saved entry in the credentials file, HOST_REPL_CREDENTIALS_PATH). " +
              "If the node was deleted, remove the saved credential and restart with --enroll <token> to re-register. " +
              `Retrying in ${fmtSeconds(backoffMs)}...`,
          );
        } else if (!wsOutcome.opened && (awaitingApproval || wsStatus === 403)) {
          // Node's global WebSocket does not expose the handshake HTTP status (403 pending looks
          // like a generic failure), so also rely on known initialStatus instead of falling back
          // to SSE (CF Hubs have no /agent/stream) or latching preferSseFallback.
          backoffMs = awaitingApproval
            ? Math.min(slowMaxBackoffMs, Math.max(backoffMs, pendingRetryMs))
            : pendingRetryMs;
          awaitingApproval = true;
          preferSseFallback = false;
          console.warn(
            `[host-repl-agent] node ${nodeLabel} is pending approval on the hub; approve it in the Hub dashboard. Retrying in ${fmtSeconds(backoffMs)}...`,
          );
        } else if (!wsOutcome.opened && (revoked || wsStatus === 401)) {
          backoffMs = revoked
            ? Math.min(slowMaxBackoffMs, Math.max(backoffMs, revokedRetryMs))
            : revokedRetryMs;
          revoked = true;
          preferSseFallback = false;
          console.warn(
            `[host-repl-agent] node ${nodeLabel} was rejected by the hub (HTTP 401 / token revoked or rotated). Retrying in ${fmtSeconds(backoffMs)}...`,
          );
        } else if (!wsOutcome.opened && mode === "auto") {
          // Only latch preferSseFallback once connectSseOnce() actually receives an OK stream so
          // 404/401/403 or transient network errors never lock out future WebSocket reconnects.
          await connectSseOnce();
        } else if (!wsOutcome.opened && wsOutcome.error) {
          throw wsOutcome.error;
        }
      } else {
        await connectSseOnce();
      }
    } catch (err) {
      if (stopped) break;
      const httpStatus = (err as { httpStatus?: number })?.httpStatus;
      if (httpStatus === 403) {
        backoffMs = awaitingApproval
          ? Math.min(slowMaxBackoffMs, Math.max(backoffMs, pendingRetryMs))
          : pendingRetryMs;
        awaitingApproval = true;
        console.warn(
          `[host-repl-agent] node ${nodeLabel} is pending approval on the hub; approve it in the Hub dashboard. Retrying in ${fmtSeconds(backoffMs)}...`,
        );
      } else if (httpStatus === 401) {
        backoffMs = revoked
          ? Math.min(slowMaxBackoffMs, Math.max(backoffMs, revokedRetryMs))
          : revokedRetryMs;
        revoked = true;
        console.warn(
          `[host-repl-agent] node ${nodeLabel} was rejected by the hub (HTTP 401 / token revoked or rotated). Retrying in ${fmtSeconds(backoffMs)}...`,
        );
      } else {
        console.error(
          `[host-repl-agent] connection error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (stopped) break;
    await sleep(backoffMs);
    const maxBackoff = awaitingApproval || revoked ? slowMaxBackoffMs : DEFAULT_MAX_BACKOFF_MS;
    backoffMs = Math.min(maxBackoff, backoffMs * 2);
  }
}

function parseTags(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let hubUrl = process.env.HOST_REPL_HUB_URL || "";
  let nodeId = process.env.HOST_REPL_NODE_ID || undefined;
  let transport = process.env.HOST_REPL_AGENT_TRANSPORT || "auto";
  let enrollToken = process.env.HOST_REPL_ENROLL_TOKEN || undefined;
  let credentialsPathArg = process.env.HOST_REPL_CREDENTIALS_PATH || undefined;
  let description = process.env.HOST_REPL_NODE_DESC || undefined;
  let tagsRaw = process.env.HOST_REPL_NODE_TAGS || undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx > 0 ? arg.slice(eqIdx + 1) : undefined;
    const val = inlineVal !== undefined ? inlineVal : args[i + 1];
    const takeValue = (): string | undefined => {
      if (inlineVal !== undefined) return inlineVal;
      if (val !== undefined) {
        i++;
        return val;
      }
      return undefined;
    };

    if (flag === "--connect") {
      const v = takeValue();
      if (v) hubUrl = v;
    } else if (flag === "--node-id") {
      const v = takeValue();
      if (v) nodeId = v;
    } else if (flag === "--transport") {
      const v = takeValue();
      if (v) transport = v;
    } else if (flag === "--enroll") {
      const v = takeValue();
      if (v) enrollToken = v;
    } else if (flag === "--credentials") {
      const v = takeValue();
      if (v) credentialsPathArg = v;
    } else if (flag === "--description") {
      const v = takeValue();
      if (v !== undefined) description = v;
    } else if (flag === "--tags") {
      const v = takeValue();
      if (v !== undefined) tagsRaw = v;
    }
  }
  const nodeToken = process.env.HOST_REPL_NODE_TOKEN || "";

  if (!hubUrl.trim()) {
    throw new Error("Hub URL is required (--connect <url> or HOST_REPL_HUB_URL).");
  }

  const config = loadConfig();
  const credentialsPath =
    credentialsPathArg?.trim() || defaultAgentCredentialsPath(config.stateDir);
  const tags = parseTags(tagsRaw);

  const resolved = await resolveOrEnrollAgentCredentials({
    hubUrl,
    nodeToken,
    enrollToken,
    nodeId,
    credentialsPath,
    description,
    tags,
    defaultShell: config.defaultShell,
  });

  if (resolved.source === "explicit") {
    console.log(
      `[host-repl-agent] using explicit node token${resolved.nodeId ? ` for node '${resolved.nodeId}'` : ""}`,
    );
  } else if (resolved.source === "stored") {
    console.log(
      `[host-repl-agent] using stored credential for node '${resolved.nodeId}' from ${credentialsPath} (status: ${resolved.status})`,
    );
  } else {
    console.log(
      `[host-repl-agent] enrolled as node '${resolved.nodeId}' (status: ${resolved.status}); credentials saved to ${credentialsPath}`,
    );
  }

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
  }).then((s) => {
    shellEnvStatus = s;
    return s;
  });

  const shellRuntime = new ShellRuntime({ isShellEnvLoaded: () => shellEnvStatus.loaded });
  const upstreamMcp = new UpstreamMcpManager({
    stateDir: config.stateDir,
    configPath: config.mcpConfigPath,
    callbackBaseUrl: `http://${config.host}:${config.port}`,
  });
  const jsRepl = new JsReplRuntime({
    extraGlobals: { mcp: upstreamMcp.createReplNamespace() },
  });
  const auditLogger = new AuditLogger(config.stateDir, config.auditEnabled);

  const callTool = createLocalToolExecutor({
    shellRuntime,
    jsRepl,
    auditLogger,
    startedAt,
    port: null,
    shellEnvReady,
    getShellEnvStatus: () => ({ ...shellEnvStatus }),
    getUpstreamMcpStatus: () => upstreamMcp.status(),
  });

  const controller = new AbortController();
  const shutdown = (sig: string) => {
    console.log(`[host-repl-agent] shutting down (${sig})...`);
    controller.abort();
    shellRuntime.cleanupAll();
    upstreamMcp.closeAll().finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  const effectiveTransport: AgentTransportMode =
    transport === "auto" && resolved.transport
      ? resolved.transport
      : (transport as AgentTransportMode);

  await runAgentClient({
    hubUrl,
    nodeToken: resolved.nodeToken,
    nodeId: resolved.nodeId,
    transport: effectiveTransport,
    callTool,
    defaultShell: shellRuntime.getStats().default_shell,
    signal: controller.signal,
    initialStatus: resolved.status,
    getLiveState: () => ({
      bg_jobs: shellRuntime.getLiveBgJobs(),
      js_sessions: jsRepl.getLiveSessions(),
    }),
    subscribeLiveState: (cb) => {
      const u1 = shellRuntime.onLiveChange(cb);
      const u2 = jsRepl.onLiveChange(cb);
      return () => {
        u1();
        u2();
      };
    },
    onStatusActive: (activeNodeId) => {
      if (resolved.status === "pending" && credentialsPath) {
        const targetId = activeNodeId || resolved.nodeId;
        if (targetId && markAgentCredentialActive(credentialsPath, hubUrl, targetId)) {
          resolved.status = "active";
          console.log(
            `[host-repl-agent] updated stored credential status for node '${targetId}' to active`,
          );
        }
      }
    },
  });
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const entryPath = path.resolve(process.argv[1]);
  if (selfPath === entryPath) return true;
  try {
    return fs.realpathSync(selfPath) === fs.realpathSync(entryPath);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main().catch((err) => {
    console.error(`[host-repl-agent] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
