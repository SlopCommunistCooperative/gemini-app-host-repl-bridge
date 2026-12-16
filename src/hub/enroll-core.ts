/**
 * Pure Web-standard host enrollment & dynamic node registry helpers shared between
 * the Node.js CLI agent (`src/cli/agent.ts`) and the Cloudflare Worker Hub (`worker/src/*`).
 *
 * Strictly zero `node:*` imports so Cloudflare Workers can bundle this file without `nodejs_compat`.
 */

export const NODE_ID_MIN_LEN = 1;
export const NODE_ID_MAX_LEN = 64;
export const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const DEFAULT_MAX_DYNAMIC_NODES = 50;
export const MAX_DYNAMIC_NODES_CEILING = 500;
export const MAX_ENROLL_BODY_BYTES = 64 * 1024;
export const MAX_OAUTH_REGISTER_BODY_BYTES = 16 * 1024;
export const DEFAULT_AGENT_CAPABILITIES = [
  "shell_exec",
  "shell_bg",
  "js_eval",
  "read_image",
  "host_status",
] as const;

export const AGENT_CLOSE_CODE_REPLACED = 4000;
export const AGENT_CLOSE_CODE_REVOKED = 4003;

export type NodeSource = "static" | "dynamic";
export type NodeStatus = "active" | "pending";

export interface HubFeatures {
  dynamic_nodes: boolean;
  enroll_enabled: boolean;
  enroll_auto_approve: boolean;
}

export interface DynamicNodeRecord {
  id: string;
  type: "agent";
  status: NodeStatus;
  token_hash: string;
  description: string;
  tags: string[];
  capabilities: string[];
  created_at: number;
  updated_at: number;
}

export interface EnrollRequestPayload {
  node_id?: string;
  hostname?: string;
  description?: string;
  tags?: string[];
  capabilities?: string[];
  info?: Record<string, unknown>;
}

export interface ValidatedEnrollRequest {
  nodeId: string;
  description: string;
  tags: string[];
  capabilities: string[];
  info: Record<string, unknown>;
}

export interface EnrollResponsePayload {
  ok: true;
  node_id: string;
  node_token: string;
  status: NodeStatus;
}

export type ValidateEnrollResult =
  | { ok: true; value: ValidatedEnrollRequest }
  | { ok: false; error: string; status: number };

const encoder = new TextEncoder();

const PREFLIGHT_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
};

/**
 * Constant-time UTF-8 string comparison for Web/Node runtimes without `node:crypto`.
 */
export function timingSafeEqualUtf8(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = encoder.encode(a);
  const bb = encoder.encode(b);
  const maxLen = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (typeof authHeader !== "string") return null;
  if (!authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  return token.length > 0 ? token : null;
}

export function isValidNodeId(id: string): boolean {
  return (
    typeof id === "string" &&
    id.length >= NODE_ID_MIN_LEN &&
    id.length <= NODE_ID_MAX_LEN &&
    NODE_ID_PATTERN.test(id)
  );
}

/**
 * Normalize an arbitrary hostname or label into a valid node ID, or `""` if none can be derived.
 */
export function normalizeNodeId(raw: string): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, NODE_ID_MAX_LEN)
    .replace(/[._-]+$/g, "");
  return isValidNodeId(cleaned) ? cleaned : "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeStringList(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function validateEnrollRequest(body: unknown): ValidateEnrollResult {
  if (!isPlainObject(body)) {
    return { ok: false, error: "Request body must be a JSON object.", status: 400 };
  }

  const info = isPlainObject(body.info) ? body.info : {};
  let nodeId = "";

  if (body.node_id !== undefined && body.node_id !== null && String(body.node_id).trim() !== "") {
    if (typeof body.node_id !== "string") {
      return { ok: false, error: "node_id must be a string.", status: 400 };
    }
    const candidate = body.node_id.trim().toLowerCase();
    if (!isValidNodeId(candidate)) {
      return {
        ok: false,
        error:
          "Invalid node_id: must be 1-64 characters matching ^[a-z0-9][a-z0-9._-]{0,63}$ (lowercase letters, digits, ., _, -).",
        status: 400,
      };
    }
    nodeId = candidate;
  } else {
    const rawHost =
      typeof body.hostname === "string" && body.hostname.trim()
        ? body.hostname
        : typeof info.hostname === "string"
          ? info.hostname
          : "";
    nodeId = normalizeNodeId(rawHost);
    if (!nodeId) {
      return {
        ok: false,
        error: "Either a valid node_id or a hostname is required for enrollment.",
        status: 400,
      };
    }
  }

  const description =
    typeof body.description === "string" ? body.description.trim().slice(0, 200) : "";
  const tags = sanitizeStringList(body.tags, 16, 40);
  const rawCaps = sanitizeStringList(body.capabilities, 16, 40);
  const capabilities = rawCaps.length > 0 ? rawCaps : [...DEFAULT_AGENT_CAPABILITIES];

  return {
    ok: true,
    value: {
      nodeId,
      description,
      tags,
      capabilities,
      info,
    },
  };
}

/**
 * Parse `ENROLL_AUTO_APPROVE`. Defaults to `true` (auto-approve for convenience).
 */
export function parseAutoApproveFlag(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  const s = String(raw).trim().toLowerCase();
  if (!s) return true;
  return !["0", "false", "no", "off"].includes(s);
}

/**
 * Parse `MAX_DYNAMIC_NODES`, clamped to `1..500`, defaulting to `50`.
 */
export function parseMaxDynamicNodes(raw: unknown): number {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_MAX_DYNAMIC_NODES;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_MAX_DYNAMIC_NODES;
  return Math.min(MAX_DYNAMIC_NODES_CEILING, Math.floor(n));
}

/**
 * Merge static and dynamic node definitions. Static entries always take precedence and appear first.
 */
export function mergeNodes<TStatic extends { id: string }, TDynamic extends { id: string }>(
  staticNodes: Iterable<TStatic>,
  dynamicNodes: Iterable<TDynamic>,
): Map<string, (TStatic & { source: "static" }) | (TDynamic & { source: "dynamic" })> {
  const merged = new Map<
    string,
    (TStatic & { source: "static" }) | (TDynamic & { source: "dynamic" })
  >();
  for (const node of staticNodes) {
    merged.set(node.id, { ...node, source: "static" });
  }
  for (const node of dynamicNodes) {
    if (!merged.has(node.id)) {
      merged.set(node.id, { ...node, source: "dynamic" });
    }
  }
  return merged;
}

export function resolveDefaultNodeId(opts: {
  persistedDefault?: string | null;
  staticDefault?: string | null;
  activeNodeIds: string[];
}): string | null {
  const activeSet = new Set(opts.activeNodeIds);
  if (opts.persistedDefault && activeSet.has(opts.persistedDefault)) {
    return opts.persistedDefault;
  }
  if (opts.staticDefault && activeSet.has(opts.staticDefault)) {
    return opts.staticDefault;
  }
  return opts.activeNodeIds[0] ?? null;
}

/**
 * Stateless Worker entry pre-flight check to reject unauthenticated/malformed agent requests
 * and handle CORS preflight BEFORE waking the Durable Object (preserves CF Free tier quota).
 *
 * Returns a `Response` when rejected/short-circuited, or `null` to forward to the DO.
 */
export function checkWorkerPreflight(
  request: Request,
  env:
    | { ENROLL_TOKEN?: unknown; OAUTH_ENABLED?: unknown; OAUTH_DYNAMIC_REGISTRATION?: unknown }
    | null
    | undefined,
): Response | null {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...PREFLIGHT_CORS_HEADERS } });
  }

  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === "/oauth/register" && request.method === "POST") {
    const headers = {
      ...PREFLIGHT_CORS_HEADERS,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    };
    if (env?.OAUTH_ENABLED === "0" || env?.OAUTH_DYNAMIC_REGISTRATION === "0") {
      return new Response(JSON.stringify({ error: "registration_disabled" }), {
        status: 404,
        headers,
      });
    }
    const contentLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_OAUTH_REGISTER_BODY_BYTES) {
      return new Response(JSON.stringify({ error: "invalid_client_metadata" }), {
        status: 413,
        headers,
      });
    }
  }
  if (pathname === "/agent/register" && request.method === "POST") {
    const expected = env?.ENROLL_TOKEN ? String(env.ENROLL_TOKEN).trim() : "";
    if (!expected) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: "Dynamic host enrollment is not enabled on this hub.",
        }),
        {
          status: 403,
          headers: { ...PREFLIGHT_CORS_HEADERS, "Content-Type": "application/json" },
        },
      );
    }
    const presented = extractBearerToken(request.headers.get("authorization"));
    if (!presented || !timingSafeEqualUtf8(presented, expected)) {
      return new Response(JSON.stringify({ ok: false, error: "Unauthorized enrollment token." }), {
        status: 401,
        headers: { ...PREFLIGHT_CORS_HEADERS, "Content-Type": "application/json" },
      });
    }
    const contentLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_ENROLL_BODY_BYTES) {
      return new Response(JSON.stringify({ ok: false, error: "Enrollment payload too large." }), {
        status: 413,
        headers: { ...PREFLIGHT_CORS_HEADERS, "Content-Type": "application/json" },
      });
    }
    return null;
  }

  if (pathname === "/agent/ws" && request.method === "GET") {
    const upgrade = (request.headers.get("upgrade") || "").toLowerCase();
    if (upgrade !== "websocket") {
      return new Response("Expected Upgrade: websocket", {
        status: 426,
        headers: {
          ...PREFLIGHT_CORS_HEADERS,
          "Content-Type": "text/plain; charset=utf-8",
          Upgrade: "websocket",
        },
      });
    }
    if (!extractBearerToken(request.headers.get("authorization"))) {
      return new Response("Unauthorized agent", {
        status: 401,
        headers: { ...PREFLIGHT_CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    return null;
  }

  return null;
}
