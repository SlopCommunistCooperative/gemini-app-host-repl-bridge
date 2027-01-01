import crypto from "node:crypto";
import os from "node:os";
import { type Context, Hono } from "hono";
import type { ExternalIdpUser } from "../auth/external-idp.js";
import type { InboundOAuthServer } from "../auth/oauth-server.js";
import type { AdminActionResult, NodeRegistry } from "../hub/registry.js";
import type { AuditLogger } from "../infra/audit.js";
import type { LiveBgJob, LiveJsSession, NodeLiveState } from "../runtime/live-state.js";
import { AuditFeed } from "./audit-feed.js";
import { prefsOf } from "./request-prefs.js";
import { renderDashboardPage, renderLoginPage } from "./templates.js";

const SESSION_COOKIE = "host_repl_ui_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const AUDIT_MAX_ENTRIES = 50;

const SENSITIVE_KEY_RE =
  /(password|passwd|secret|token|authorization|api[_-]?key|cookie|credential)/i;

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(rawHeader: string | undefined): Record<string, string> {
  const raw = rawHeader || "";
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function isSecureRequest(c: Context): boolean {
  const xfProto = c.req.header("x-forwarded-proto");
  if (xfProto) {
    const proto = xfProto.split(",")[0]?.trim().toLowerCase();
    if (proto === "https") return true;
  }
  try {
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return false;
  }
}

function getRequestOrigin(c: Context): string | null {
  try {
    const parsed = new URL(c.req.url);
    const xfProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    const proto = xfProto === "https" || xfProto === "http" ? `${xfProto}:` : parsed.protocol;
    const xfHost = c.req.header("x-forwarded-host")?.split(",")[0]?.trim();
    const host = xfHost || c.req.header("host")?.trim() || parsed.host;
    return `${proto}//${host}`;
  } catch {
    return null;
  }
}

function isSameOrigin(originHeader: string, expectedOrigin: string | null): boolean {
  if (!expectedOrigin) return false;
  try {
    return new URL(originHeader).origin === expectedOrigin;
  } catch {
    return false;
  }
}

export function redactString(str: unknown): string {
  let s = String(str);
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]");
  s = s.replace(/Basic\s+[A-Za-z0-9+/=]{6,}/gi, "Basic [REDACTED]");
  s = s.replace(
    /((?:password|passwd|token|secret|api_key|apikey|auth_token|node_token|client_secret)\s*[:=]\s*['"]?)[^\s'"&;]+/gi,
    "$1[REDACTED]",
  );
  s = s.replace(/\b(?:at|rt|sec)_[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_TOKEN]");
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED_GH_TOKEN]");
  s = s.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]");
  return s;
}

export function sanitizeValue(val: unknown, depth = 0): unknown {
  if (depth > 6) return "[…]";
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return redactString(val);
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (Array.isArray(val)) {
    return val.slice(0, 50).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(val);
}

export function readRecentAuditEntries(
  logPath: string | null | undefined,
  limit = AUDIT_MAX_ENTRIES,
): unknown[] {
  const feed = new AuditFeed(logPath, sanitizeValue, limit);
  feed.catchUp();
  return feed.list();
}

export interface FleetDashboardStats {
  activeSessions?: number;
  activeSseStreams?: number;
  shell?: { default_shell?: string; [key: string]: unknown } | null;
  jsRepl?: Record<string, unknown> | null;
}

export interface FleetDashboardUIOptions {
  oauthProvider?: InboundOAuthServer | null;
  nodeRegistry?: NodeRegistry | null;
  auditLogger?: AuditLogger | null;
  externalIdp?: { enabled: boolean; displayName: string } | null;
  allowPassword?: boolean;
  staticToken?: string | null;
  startedAt?: number;
  getStats?: () => FleetDashboardStats;
  getLocalLiveState?: () => NodeLiveState;
  isAuthorized?: (authHeader: string | undefined) => boolean;
}

interface UiSession {
  createdAt: number;
  expiresAt: number;
  user?: ExternalIdpUser;
}

export class FleetDashboardUI {
  readonly enabled: boolean;
  private readonly oauthProvider: InboundOAuthServer | null;
  private readonly nodeRegistry: NodeRegistry | null;
  private readonly auditLogger: AuditLogger | null;
  private readonly auditFeed: AuditFeed;
  private readonly externalIdp: { enabled: boolean; displayName: string } | null;
  private readonly allowPassword: boolean;
  private readonly staticToken: string | null;
  private readonly startedAt: number;
  private readonly getStats?: () => FleetDashboardStats;
  private readonly getLocalLiveState?: () => NodeLiveState;
  private readonly isAuthorized?: (authHeader: string | undefined) => boolean;
  private readonly sessions = new Map<string, UiSession>();

  constructor(opts: FleetDashboardUIOptions) {
    this.oauthProvider = opts.oauthProvider ?? null;
    this.nodeRegistry = opts.nodeRegistry ?? null;
    this.auditLogger = opts.auditLogger ?? null;
    this.auditFeed = new AuditFeed(
      this.auditLogger?.getLogPath(),
      sanitizeValue,
      AUDIT_MAX_ENTRIES,
    );
    this.externalIdp = opts.externalIdp ?? null;
    this.allowPassword = opts.allowPassword ?? true;
    this.staticToken = opts.staticToken ? String(opts.staticToken).trim() : null;
    this.startedAt = opts.startedAt ?? Date.now();
    this.getStats = opts.getStats;
    this.getLocalLiveState = opts.getLocalLiveState;
    this.isAuthorized = opts.isAuthorized;
    this.enabled = Boolean(
      this.oauthProvider?.enabled || this.nodeRegistry?.enabled || this.externalIdp?.enabled,
    );
  }

  private getExpectedPassword(): string | null {
    if (this.oauthProvider?.enabled) {
      const pw = this.oauthProvider.getPassword();
      if (pw) return pw;
    }
    return this.staticToken || null;
  }

  private pruneSessions(): void {
    const now = Date.now();
    for (const [k, v] of this.sessions.entries()) {
      if (v.expiresAt <= now) this.sessions.delete(k);
    }
  }

  getSession(c: Context): { authenticated: boolean; user?: ExternalIdpUser } {
    this.pruneSessions();
    const cookies = parseCookies(c.req.header("cookie"));
    const sid = cookies[SESSION_COOKIE];
    if (!sid) return { authenticated: false };
    const sess = this.sessions.get(sid);
    if (!sess || sess.expiresAt <= Date.now()) {
      this.sessions.delete(sid);
      return { authenticated: false };
    }
    return { authenticated: true, user: sess.user };
  }

  private isCookieAuthenticated(c: Context): boolean {
    return this.getSession(c).authenticated;
  }

  issueSession(c: Context, user?: ExternalIdpUser): string {
    const token = crypto.randomBytes(32).toString("base64url");
    this.sessions.set(token, {
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
      user,
    });
    const cookie = this.buildSessionCookie(c, token, Math.floor(SESSION_TTL_MS / 1000));
    c.header("Set-Cookie", cookie);
    this.auditLogger?.write({
      event: user ? "ui_idp_login_succeeded" : "ui_login_succeeded",
      provider: user?.provider,
      user: user?.email || user?.username || user?.sub,
    });
    return cookie;
  }

  renderLoginError(
    c: Context,
    errorMessage: string,
    status: 400 | 401 | 403 | 502 | 503 = 403,
  ): Response {
    return c.html(
      renderLoginPage({
        ...prefsOf(c),
        errorMessage,
        oauthEnabled: Boolean(this.oauthProvider?.enabled),
        idpName: this.externalIdp?.enabled ? this.externalIdp.displayName : undefined,
        allowPassword: this.allowPassword,
      }),
      status,
      {
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
      },
    );
  }

  private buildSessionCookie(c: Context, token: string, maxAgeSec: number): string {
    const parts = [
      `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
      "HttpOnly",
      "SameSite=Lax",
      "Path=/",
      `Max-Age=${maxAgeSec}`,
    ];
    if (isSecureRequest(c)) {
      parts.push("Secure");
    }
    return parts.join("; ");
  }

  /** `node` asks for that machine's own records too, however long ago they were made. */
  buildFleetPayload(node?: string): Record<string, unknown> {
    const stats: FleetDashboardStats = this.getStats ? this.getStats() : {};
    let nodes: Record<string, unknown>[] = [];
    let defaultNode: string | null = "local";
    let totalNodes = 0;
    let onlineCount = 0;
    let pendingCount = 0;

    if (this.nodeRegistry?.enabled) {
      const listed = this.nodeRegistry.listNodes({ includePending: true });
      nodes = listed.nodes || [];
      defaultNode = listed.default_node;
      totalNodes = listed.total;
      onlineCount = listed.online_count;
      pendingCount = listed.pending_count;
    } else {
      nodes = [
        {
          id: "local",
          type: "local",
          source: "static",
          status: "active",
          online: true,
          is_default: true,
          description: `Local host (${os.hostname()})`,
          tags: ["local", process.platform],
          platform: process.platform,
          arch: process.arch,
          hostname: os.hostname(),
          node_version: process.version,
          default_shell:
            stats.shell?.default_shell || process.env.HOST_REPL_SHELL || process.env.SHELL || "",
          capabilities: ["shell_exec", "shell_bg", "js_eval", "read_image", "host_status"],
        },
      ];
      totalNodes = 1;
      onlineCount = 1;
    }

    const localNode = this.nodeRegistry?.enabled
      ? (this.nodeRegistry.localNodeId ?? defaultNode ?? "")
      : (defaultNode ?? "local");
    const namesOf = (id: string) => (id === localNode ? [id, ""] : [id]);
    this.auditFeed.catchUp();
    nodes = nodes.map((n) => ({
      ...n,
      last_used_at: this.auditFeed.lastUsed(namesOf(String(n.id))),
    }));
    const audit = this.auditFeed.list(node ? namesOf(node) : []);
    const features = this.nodeRegistry?.enabled
      ? this.nodeRegistry.getFeatures()
      : { dynamic_nodes: false, enroll_enabled: false, enroll_auto_approve: false };

    const liveBgJobs: Array<LiveBgJob & { node: string }> = [];
    const liveJsSessions: Array<LiveJsSession & { node: string }> = [];
    const appendLive = (nodeId: string, state: NodeLiveState | undefined) => {
      if (!state) return;
      for (const j of state.bg_jobs || []) {
        liveBgJobs.push({ ...j, node: nodeId });
      }
      for (const sess of state.js_sessions || []) {
        liveJsSessions.push({ ...sess, node: nodeId });
      }
    };
    const hasLocalNode = !this.nodeRegistry?.enabled || Boolean(this.nodeRegistry.localNodeId);
    if (hasLocalNode && this.getLocalLiveState) {
      appendLive(localNode || "local", this.getLocalLiveState());
    }
    if (this.nodeRegistry?.enabled) {
      const remoteStates = this.nodeRegistry.getLiveStates();
      for (const [nodeId, state] of Object.entries(remoteStates)) {
        appendLive(nodeId, state);
      }
    }
    liveBgJobs.sort((a, b) => b.started_at - a.started_at);
    liveJsSessions.sort((a, b) => b.updated_at - a.updated_at);

    return {
      ok: true,
      now: Date.now(),
      hub: {
        enabled: Boolean(this.nodeRegistry?.enabled),
        default_node: defaultNode,
        total_nodes: totalNodes,
        online_nodes: onlineCount,
        pending_nodes: pendingCount,
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        node_version: process.version,
        uptime_ms: Date.now() - this.startedAt,
        active_sessions: stats.activeSessions ?? 0,
        active_sse_streams: stats.activeSseStreams ?? 0,
        shell: stats.shell ?? null,
        js_repl: stats.jsRepl ?? null,
        oauth: this.oauthProvider ? this.oauthProvider.getStats() : { enabled: false },
        features,
      },
      nodes,
      live: {
        bg_jobs: liveBgJobs,
        js_sessions: liveJsSessions,
      },
      audit,
    };
  }

  createRoutes(): Hono {
    const app = new Hono();

    const htmlHeaders = {
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
    };
    const loginPage = (c: Context, error?: "wrong" | "not_configured" | "password_disabled") =>
      renderLoginPage({
        ...prefsOf(c),
        error,
        oauthEnabled: Boolean(this.oauthProvider?.enabled),
        idpName: this.externalIdp?.enabled ? this.externalIdp.displayName : undefined,
        allowPassword: this.allowPassword,
      });

    app.get("/login", (c) => {
      if (this.isCookieAuthenticated(c)) {
        return c.redirect("/", 302);
      }
      return c.html(loginPage(c), 200, htmlHeaders);
    });

    app.post("/login", async (c) => {
      if (!this.allowPassword) {
        return c.html(loginPage(c, "password_disabled"), 403, htmlHeaders);
      }
      const expected = this.getExpectedPassword();
      if (!expected) {
        return c.html(loginPage(c, "not_configured"), 503, htmlHeaders);
      }

      let password = "";
      const ct = (c.req.header("content-type") || "").toLowerCase();
      if (ct.includes("application/json")) {
        try {
          const parsed = (await c.req.json()) as { password?: unknown };
          password = String(parsed?.password || "");
        } catch {
          password = "";
        }
      } else {
        try {
          const raw = await c.req.text();
          password = new URLSearchParams(raw).get("password") || "";
        } catch {
          password = "";
        }
      }

      if (!timingSafeEqualStr(password, expected)) {
        this.auditLogger?.write({ event: "ui_login_failed" });
        return c.html(loginPage(c, "wrong"), 403, htmlHeaders);
      }

      this.issueSession(c);
      return c.redirect("/", 302);
    });

    app.post("/logout", (c) => {
      const cookies = parseCookies(c.req.header("cookie"));
      const sid = cookies[SESSION_COOKIE];
      if (sid) this.sessions.delete(sid);
      c.header("Set-Cookie", this.buildSessionCookie(c, "", 0));
      return c.redirect("/login", 302);
    });

    app.get("/", (c) => {
      if (!this.isCookieAuthenticated(c)) {
        return c.redirect("/login", 302);
      }
      return c.html(
        renderDashboardPage({ ...prefsOf(c), initial: this.buildFleetPayload() }),
        200,
        htmlHeaders,
      );
    });

    const noStore = { "Cache-Control": "no-store" };

    const authorizeAdminApi = (c: Context, mutating = false): Response | null => {
      const bearerAuthed = Boolean(this.isAuthorized?.(c.req.header("authorization")));
      const cookieAuthed = bearerAuthed ? false : this.isCookieAuthenticated(c);
      if (!bearerAuthed && !cookieAuthed) {
        return c.json({ ok: false, error: "Unauthorized" }, 401, noStore);
      }
      if (mutating && cookieAuthed && !bearerAuthed) {
        const origin = c.req.header("origin");
        if (origin && !isSameOrigin(origin, getRequestOrigin(c))) {
          return c.json({ ok: false, error: "Cross-origin request rejected." }, 403, noStore);
        }
      }
      return null;
    };

    const sendAdminResult = (c: Context, result: AdminActionResult): Response => {
      if (!result.ok) {
        const { status, ...body } = result;
        return c.json(body, status as 400 | 403 | 404 | 409, noStore);
      }
      return c.json(result, 200, noStore);
    };

    app.get("/api/fleet", (c) => {
      const authed =
        this.isCookieAuthenticated(c) ||
        Boolean(this.isAuthorized?.(c.req.header("authorization")));
      if (!authed) {
        return c.json({ error: "Unauthorized" }, 401, noStore);
      }
      return c.json(this.buildFleetPayload(c.req.query("node")), 200, noStore);
    });

    app.get("/api/nodes", (c) => {
      const denied = authorizeAdminApi(c, false);
      if (denied) return denied;
      if (!this.nodeRegistry?.enabled) {
        return c.json({ ok: false, error: "Hub mode is not enabled." }, 404, noStore);
      }
      const listed = this.nodeRegistry.adminListNodes();
      const localNode = this.nodeRegistry.localNodeId ?? listed.default_node ?? "";
      const namesOf = (id: string) => (id === localNode ? [id, ""] : [id]);
      this.auditFeed.catchUp();
      return c.json(
        {
          ...listed,
          nodes: listed.nodes.map((n) => ({
            ...n,
            last_used_at: this.auditFeed.lastUsed(namesOf(String(n.id))),
          })),
        },
        200,
        noStore,
      );
    });

    app.post("/api/nodes", async (c) => {
      const denied = authorizeAdminApi(c, true);
      if (denied) return denied;
      if (!this.nodeRegistry?.enabled) {
        return c.json({ ok: false, error: "Hub mode is not enabled." }, 404, noStore);
      }
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body." }, 400, noStore);
      }
      const result = this.nodeRegistry.createDynamicNode(body);
      if (!result.ok) {
        const { status = 400, ...rest } = result;
        return c.json(rest, status as 400 | 401 | 403 | 404 | 409 | 429, noStore);
      }
      return c.json(result, 201, noStore);
    });

    app.post("/api/nodes/:id/approve", (c) => {
      const denied = authorizeAdminApi(c, true);
      if (denied) return denied;
      if (!this.nodeRegistry?.enabled) {
        return c.json({ ok: false, error: "Hub mode is not enabled." }, 404, noStore);
      }
      return sendAdminResult(c, this.nodeRegistry.approveNode(c.req.param("id")));
    });

    app.post("/api/nodes/:id/rotate-token", (c) => {
      const denied = authorizeAdminApi(c, true);
      if (denied) return denied;
      if (!this.nodeRegistry?.enabled) {
        return c.json({ ok: false, error: "Hub mode is not enabled." }, 404, noStore);
      }
      return sendAdminResult(c, this.nodeRegistry.rotateNodeToken(c.req.param("id")));
    });

    app.post("/api/nodes/:id/default", (c) => {
      const denied = authorizeAdminApi(c, true);
      if (denied) return denied;
      if (!this.nodeRegistry?.enabled) {
        return c.json({ ok: false, error: "Hub mode is not enabled." }, 404, noStore);
      }
      return sendAdminResult(c, this.nodeRegistry.setDefaultNode(c.req.param("id")));
    });

    app.delete("/api/nodes/:id", (c) => {
      const denied = authorizeAdminApi(c, true);
      if (denied) return denied;
      if (!this.nodeRegistry?.enabled) {
        return c.json({ ok: false, error: "Hub mode is not enabled." }, 404, noStore);
      }
      return sendAdminResult(c, this.nodeRegistry.removeNode(c.req.param("id")));
    });

    app.get("/api/oauth/clients", (c) => {
      const denied = authorizeAdminApi(c, false);
      if (denied) return denied;
      if (!this.oauthProvider?.enabled) {
        return c.json({ ok: true, enabled: false, clients: [] }, 200, noStore);
      }
      return c.json(
        { ok: true, enabled: true, clients: this.oauthProvider.listClients() },
        200,
        noStore,
      );
    });

    app.post("/api/oauth/clients/cleanup", (c) => {
      const denied = authorizeAdminApi(c, true);
      if (denied) return denied;
      if (!this.oauthProvider?.enabled) {
        return c.json({ ok: false, error: "OAuth is not enabled." }, 404, noStore);
      }
      return c.json(this.oauthProvider.cleanupUnusedClients(), 200, noStore);
    });

    app.patch("/api/oauth/clients/:id", async (c) => {
      const denied = authorizeAdminApi(c, true);
      if (denied) return denied;
      if (!this.oauthProvider?.enabled) {
        return c.json({ ok: false, error: "OAuth is not enabled." }, 404, noStore);
      }
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body." }, 400, noStore);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return c.json({ ok: false, error: "Body must be a JSON object." }, 400, noStore);
      }
      const result = this.oauthProvider.updateClientAlias(
        c.req.param("id"),
        (body as { alias?: unknown }).alias,
      );
      if (!result.ok) {
        const { status = 400, ...rest } = result;
        return c.json(rest, status as 400 | 404, noStore);
      }
      return c.json(result, 200, noStore);
    });

    app.delete("/api/oauth/clients/:id", (c) => {
      const denied = authorizeAdminApi(c, true);
      if (denied) return denied;
      if (!this.oauthProvider?.enabled) {
        return c.json({ ok: false, error: "OAuth is not enabled." }, 404, noStore);
      }
      const result = this.oauthProvider.revokeClient(c.req.param("id"));
      if (!result.ok) {
        const { status = 400, ...body } = result;
        return c.json(body, status as 400 | 404, noStore);
      }
      return c.json(result, 200, noStore);
    });

    return app;
  }
}
