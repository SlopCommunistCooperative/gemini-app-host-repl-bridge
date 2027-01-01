import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { CallerIdentity } from "../infra/audit.js";
import { prefsOf } from "../ui/request-prefs.js";
import { renderConsentPage, renderMessagePage } from "../ui/templates.js";
import type { ExternalIdpUser } from "./external-idp.js";

const DEFAULT_ACCESS_TTL_SEC = 3600;
const DEFAULT_REFRESH_TTL_SEC = 30 * 24 * 3600;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;

interface RegisteredClient {
  client_id: string;
  client_secret: string | null;
  client_name: string;
  alias?: string | null;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  created_at: number;
  last_used_at?: number | null;
  request_count?: number;
}

interface StoredAccessToken {
  client_id: string;
  scope: string;
  resource?: string;
  expires_at: number;
}

interface StoredRefreshToken {
  client_id: string;
  scope: string;
  resource?: string;
  expires_at: number;
}

interface AuthCodeRecord {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource?: string;
  expires_at: number;
}

interface PendingConsent {
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  state: string;
  scope: string;
  resource?: string;
  expires_at: number;
}

interface PersistedOAuthServerState {
  clients: Record<string, RegisteredClient>;
  accessTokens: Record<string, StoredAccessToken>;
  refreshTokens: Record<string, StoredRefreshToken>;
}

export interface InboundOAuthServerOptions {
  enabled: boolean;
  stateDir: string;
  publicUrl?: string;
  password?: string;
  allowPassword?: boolean;
  externalIdp?: { enabled: boolean; displayName: string } | null;
  getBrowserSession?: (c: Context) => { authenticated: boolean; user?: ExternalIdpUser };
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
  staticClient?: {
    clientId: string;
    clientSecret?: string;
    clientName?: string;
    redirectUris: string[];
  };
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64url");
}

function randomToken(bytes = 32): string {
  return base64Url(crypto.randomBytes(bytes));
}

function sha256Base64Url(input: string): string {
  return base64Url(crypto.createHash("sha256").update(input, "utf8").digest());
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isValidRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function matchRedirectUri(registeredUris: string[], requestedUri: string): boolean {
  if (registeredUris.includes(requestedUri)) return true;
  try {
    const reqUrl = new URL(requestedUri);
    for (const pattern of registeredUris) {
      if (pattern.includes("*")) {
        const regexStr = `^${pattern
          .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, "[^/]+")}$`;
        if (new RegExp(regexStr).test(requestedUri)) return true;
      }
      // Allow Google / Gemini dynamic subdomains when base google/googleusercontent URI is registered
      if (
        (reqUrl.hostname.endsWith(".google.com") ||
          reqUrl.hostname.endsWith(".googleusercontent.com")) &&
        pattern.startsWith("https://") &&
        (pattern.includes("google.com") || pattern.includes("googleusercontent.com"))
      ) {
        const patUrl = new URL(pattern);
        if (patUrl.pathname === reqUrl.pathname) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

const RegisterSchema = z.object({
  client_name: z.string().min(1).max(200).default("MCP Client"),
  redirect_uris: z.array(z.string().min(1)).min(1),
  grant_types: z.array(z.string()).default(["authorization_code", "refresh_token"]),
  response_types: z.array(z.string()).default(["code"]),
  token_endpoint_auth_method: z.string().default("none"),
});

export class InboundOAuthServer {
  readonly enabled: boolean;
  private readonly stateDir: string;
  private readonly statePath: string;
  private readonly passwordPath: string;
  private readonly publicUrl?: string;
  private readonly accessTokenTtlSec: number;
  private readonly refreshTokenTtlSec: number;
  private readonly password: string;
  private readonly allowPassword: boolean;
  private readonly staticClientId: string | null;
  private readonly externalIdp: { enabled: boolean; displayName: string } | null;
  private readonly getBrowserSession?: (c: Context) => {
    authenticated: boolean;
    user?: ExternalIdpUser;
  };

  private clients = new Map<string, RegisteredClient>();
  private accessTokens = new Map<string, StoredAccessToken>();
  private refreshTokens = new Map<string, StoredRefreshToken>();
  private authCodes = new Map<string, AuthCodeRecord>();
  private pendingConsents = new Map<string, PendingConsent>();

  constructor(options: InboundOAuthServerOptions) {
    this.enabled = options.enabled;
    this.stateDir = options.stateDir;
    this.statePath = path.join(options.stateDir, "oauth-state.json");
    this.passwordPath = path.join(options.stateDir, "oauth-password");
    this.publicUrl = options.publicUrl?.replace(/\/+$/, "");
    this.accessTokenTtlSec = options.accessTokenTtlSec ?? DEFAULT_ACCESS_TTL_SEC;
    this.refreshTokenTtlSec = options.refreshTokenTtlSec ?? DEFAULT_REFRESH_TTL_SEC;
    this.externalIdp = options.externalIdp ?? null;
    this.getBrowserSession = options.getBrowserSession;
    this.allowPassword =
      options.allowPassword ?? Boolean(options.password?.trim() || !this.externalIdp?.enabled);
    this.staticClientId = options.staticClient?.clientId ?? null;

    if (!this.enabled) {
      this.password = "";
      return;
    }

    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    this.password = this.allowPassword ? this.loadOrGeneratePassword(options.password) : "";
    this.loadState();

    if (options.staticClient) {
      const existing = this.clients.get(options.staticClient.clientId);
      this.clients.set(options.staticClient.clientId, {
        client_id: options.staticClient.clientId,
        client_secret: options.staticClient.clientSecret ?? null,
        client_name:
          options.staticClient.clientName ?? existing?.client_name ?? "Configured MCP Client",
        alias: existing?.alias ?? null,
        redirect_uris: options.staticClient.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: options.staticClient.clientSecret
          ? "client_secret_post"
          : "none",
        created_at: existing?.created_at ?? Date.now(),
        last_used_at: existing?.last_used_at ?? null,
        request_count: existing?.request_count ?? 0,
      });
    }
  }

  private loadOrGeneratePassword(envPassword?: string): string {
    if (envPassword?.trim()) return envPassword.trim();
    if (fs.existsSync(this.passwordPath)) {
      const existing = fs.readFileSync(this.passwordPath, "utf8").trim();
      if (existing) return existing;
    }
    const generated = randomToken(18);
    fs.writeFileSync(this.passwordPath, `${generated}\n`, { encoding: "utf8", mode: 0o600 });
    console.log(
      `[host-repl-mcp] Generated OAuth approval password at ${this.passwordPath} (set HOST_REPL_OAUTH_PASSWORD to override)`,
    );
    return generated;
  }

  private loadState(): void {
    if (!fs.existsSync(this.statePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as Record<string, unknown>;
      const now = Date.now();

      // Support both current Record<id, item> format and legacy pre-refactor array format
      if (Array.isArray(raw.clients)) {
        for (const c of raw.clients as RegisteredClient[]) {
          if (c && typeof c.client_id === "string" && c.client_id) {
            this.clients.set(c.client_id, c);
          }
        }
      } else if (raw.clients && typeof raw.clients === "object") {
        for (const [k, v] of Object.entries(raw.clients as Record<string, RegisteredClient>)) {
          if (v && typeof v === "object") this.clients.set(k, v);
        }
      }

      const loadTokens = (
        source: unknown,
        target: Map<string, StoredAccessToken | StoredRefreshToken>,
      ) => {
        if (Array.isArray(source)) {
          for (const item of source as Array<Record<string, unknown>>) {
            const token = typeof item?.token === "string" ? item.token : "";
            const clientId =
              typeof item?.client_id === "string"
                ? item.client_id
                : typeof item?.clientId === "string"
                  ? item.clientId
                  : "";
            const expiresAt =
              typeof item?.expires_at === "number"
                ? item.expires_at
                : typeof item?.expiresAt === "number"
                  ? item.expiresAt
                  : 0;
            if (token && clientId && expiresAt > now) {
              target.set(token, {
                client_id: clientId,
                scope: typeof item.scope === "string" ? item.scope : "mcp:tools",
                resource: typeof item.resource === "string" ? item.resource : undefined,
                expires_at: expiresAt,
              });
            }
          }
        } else if (source && typeof source === "object") {
          for (const [k, v] of Object.entries(source as Record<string, StoredAccessToken>)) {
            if (v && typeof v.expires_at === "number" && v.expires_at > now) {
              target.set(k, v);
            }
          }
        }
      };

      loadTokens(raw.accessTokens, this.accessTokens);
      loadTokens(raw.refreshTokens, this.refreshTokens);
    } catch {
      // Ignore corrupt state
    }
  }

  private saveState(): void {
    const payload: PersistedOAuthServerState = {
      clients: Object.fromEntries(this.clients),
      accessTokens: Object.fromEntries(this.accessTokens),
      refreshTokens: Object.fromEntries(this.refreshTokens),
    };
    fs.writeFileSync(this.statePath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  getOrigin(c: Context): string {
    if (this.publicUrl) return this.publicUrl;
    const proto =
      c.req.header("x-forwarded-proto") || new URL(c.req.url).protocol.replace(/:$/, "");
    const host =
      c.req.header("x-forwarded-host") || c.req.header("host") || new URL(c.req.url).host;
    return `${proto}://${host}`;
  }

  getWwwAuthenticateHeader(c: Context): string {
    return `Bearer resource_metadata="${this.getOrigin(c)}/.well-known/oauth-protected-resource"`;
  }

  getPassword(): string {
    return this.password;
  }

  getPublicUrl(): string | undefined {
    return this.publicUrl;
  }

  getStats() {
    const now = Date.now();
    let activeAccess = 0;
    for (const v of this.accessTokens.values()) {
      if (v.expires_at > now) activeAccess++;
    }
    let activeRefresh = 0;
    for (const v of this.refreshTokens.values()) {
      if (v.expires_at > now) activeRefresh++;
    }
    return {
      enabled: this.enabled,
      registered_clients: this.clients.size,
      active_access_tokens: activeAccess,
      active_refresh_tokens: activeRefresh,
    };
  }

  listClients() {
    const now = Date.now();
    const accessCounts = new Map<string, number>();
    const refreshCounts = new Map<string, number>();
    for (const [k, v] of this.accessTokens.entries()) {
      if (v.expires_at <= now) {
        this.accessTokens.delete(k);
        continue;
      }
      accessCounts.set(v.client_id, (accessCounts.get(v.client_id) ?? 0) + 1);
    }
    for (const [k, v] of this.refreshTokens.entries()) {
      if (v.expires_at <= now) {
        this.refreshTokens.delete(k);
        continue;
      }
      refreshCounts.set(v.client_id, (refreshCounts.get(v.client_id) ?? 0) + 1);
    }

    const clients = Array.from(this.clients.values()).map((c) => {
      const activeAccess = accessCounts.get(c.client_id) ?? 0;
      const activeRefresh = refreshCounts.get(c.client_id) ?? 0;
      return {
        client_id: c.client_id,
        client_name: c.client_name || c.client_id,
        alias: c.alias ?? null,
        redirect_uris: Array.isArray(c.redirect_uris) ? c.redirect_uris : [],
        created_at: c.created_at ?? null,
        last_used_at: c.last_used_at ?? null,
        request_count: c.request_count ?? 0,
        is_static: this.staticClientId !== null && c.client_id === this.staticClientId,
        active_access_tokens: activeAccess,
        active_refresh_tokens: activeRefresh,
        active_tokens: activeAccess + activeRefresh,
      };
    });

    clients.sort((a, b) => {
      if (b.active_tokens !== a.active_tokens) return b.active_tokens - a.active_tokens;
      const lastDiff = Number(b.last_used_at || 0) - Number(a.last_used_at || 0);
      if (lastDiff !== 0) return lastDiff;
      return Number(b.created_at || 0) - Number(a.created_at || 0);
    });
    return clients;
  }

  updateClientAlias(clientId: string, rawAlias: unknown) {
    const id = String(clientId || "").trim();
    const client = id ? this.clients.get(id) : undefined;
    if (!client) {
      return { ok: false as const, status: 404, error: "OAuth client not found." };
    }
    if (rawAlias !== null && rawAlias !== undefined && typeof rawAlias !== "string") {
      return { ok: false as const, status: 400, error: "Alias must be a string or null." };
    }
    const trimmed = typeof rawAlias === "string" ? rawAlias.trim() : "";
    if (trimmed.length > 120) {
      return { ok: false as const, status: 400, error: "Alias must be at most 120 characters." };
    }
    const normalized = trimmed || null;
    client.alias = normalized;
    this.saveState();
    return {
      ok: true as const,
      client_id: id,
      client_name: client.client_name || id,
      alias: normalized,
    };
  }

  cleanupUnusedClients() {
    const now = Date.now();
    const activeIds = new Set<string>();
    let pruned = false;
    for (const [k, v] of this.accessTokens.entries()) {
      if (v.expires_at <= now) {
        this.accessTokens.delete(k);
        pruned = true;
        continue;
      }
      activeIds.add(v.client_id);
    }
    for (const [k, v] of this.refreshTokens.entries()) {
      if (v.expires_at <= now) {
        this.refreshTokens.delete(k);
        pruned = true;
        continue;
      }
      activeIds.add(v.client_id);
    }
    for (const [k, v] of this.authCodes.entries()) {
      if (v.expires_at <= now) {
        this.authCodes.delete(k);
      }
    }
    const removedIds: string[] = [];
    for (const id of Array.from(this.clients.keys())) {
      if (this.staticClientId !== null && id === this.staticClientId) continue;
      if (activeIds.has(id)) continue;
      this.clients.delete(id);
      for (const [k, v] of this.authCodes.entries()) {
        if (v.client_id === id) {
          this.authCodes.delete(k);
        }
      }
      removedIds.push(id);
    }
    if (removedIds.length > 0 || pruned) {
      this.saveState();
    }
    return {
      ok: true as const,
      removed_count: removedIds.length,
      removed_client_ids: removedIds,
    };
  }

  revokeClient(clientId: string) {
    const id = String(clientId || "").trim();
    if (!id || !this.clients.has(id)) {
      return { ok: false as const, status: 404, error: "OAuth client not found." };
    }
    let revokedAccess = 0;
    let revokedRefresh = 0;
    for (const [k, v] of this.accessTokens.entries()) {
      if (v.client_id === id) {
        this.accessTokens.delete(k);
        revokedAccess++;
      }
    }
    for (const [k, v] of this.refreshTokens.entries()) {
      if (v.client_id === id) {
        this.refreshTokens.delete(k);
        revokedRefresh++;
      }
    }
    for (const [k, v] of this.authCodes.entries()) {
      if (v.client_id === id) {
        this.authCodes.delete(k);
      }
    }
    const isStatic = this.staticClientId !== null && id === this.staticClientId;
    const removedClient = !isStatic;
    if (removedClient) {
      this.clients.delete(id);
    }
    this.saveState();
    return {
      ok: true as const,
      client_id: id,
      removed_client: removedClient,
      revoked_access_tokens: revokedAccess,
      revoked_refresh_tokens: revokedRefresh,
    };
  }

  validateAccessToken(
    authHeader: string | undefined,
    options?: { recordUsage?: boolean },
  ): CallerIdentity | null {
    if (!this.enabled || !authHeader) return null;
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match?.[1]) return null;
    const token = match[1].trim();
    const record = this.accessTokens.get(token);
    if (!record) return null;
    const now = Date.now();
    if (record.expires_at <= now) {
      this.accessTokens.delete(token);
      this.saveState();
      return null;
    }
    const client = this.clients.get(record.client_id);
    if (options?.recordUsage !== false && client) {
      client.last_used_at = now;
      client.request_count = (client.request_count ?? 0) + 1;
      this.saveState();
    }
    return {
      auth_type: "oauth",
      client_id: record.client_id,
      client_name: client?.client_name || record.client_id,
      alias: client?.alias ?? null,
    };
  }

  verifyAccessToken(authHeader: string | undefined): boolean {
    return Boolean(this.validateAccessToken(authHeader, { recordUsage: false }));
  }

  private consentPage(
    c: Context,
    csrf: string,
    consent: PendingConsent,
    opts: { error?: "wrong" | "sso_required"; authenticatedUser?: string; returnTo?: string } = {},
  ): string {
    return renderConsentPage({
      ...prefsOf(c),
      clientName: consent.client_name,
      redirectUri: consent.redirect_uri,
      fields: { csrf },
      error: opts.error,
      idpName: this.externalIdp?.enabled ? this.externalIdp.displayName : undefined,
      allowPassword: this.allowPassword,
      authenticatedUser: opts.authenticatedUser,
      returnTo: opts.returnTo,
    });
  }

  private authErrorPage(c: Context, reason: string) {
    return c.html(renderMessagePage({ ...prefsOf(c), kind: "auth_error", reason }), 400, {
      "Cache-Control": "no-store",
    });
  }

  private async parseTokenBody(c: Context): Promise<Record<string, string>> {
    const contentType = (c.req.header("content-type") || "").toLowerCase();
    if (contentType.includes("application/json")) {
      const json = (await c.req.json()) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(json)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
    const raw = await c.req.text();
    const params = new URLSearchParams(raw);
    const out: Record<string, string> = {};
    for (const [k, v] of params.entries()) {
      out[k] = v;
    }
    return out;
  }

  createRoutes(): Hono {
    const router = new Hono();

    // RFC 9728 Protected Resource Metadata
    const protectedResourceHandler = (c: Context) => {
      const origin = this.getOrigin(c);
      return c.json({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp:tools"],
      });
    };
    router.get("/.well-known/oauth-protected-resource", protectedResourceHandler);
    router.get("/.well-known/oauth-protected-resource/mcp", protectedResourceHandler);

    // RFC 8414 Authorization Server Metadata
    router.get("/.well-known/oauth-authorization-server", (c) => {
      const origin = this.getOrigin(c);
      return c.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        revocation_endpoint: `${origin}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: [
          "none",
          "client_secret_post",
          "client_secret_basic",
        ],
        scopes_supported: ["mcp:tools"],
      });
    });

    // RFC 7591 Dynamic Client Registration
    router.post("/oauth/register", async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "invalid_client_metadata", error_description: "Invalid JSON" }, 400);
      }

      const parsed = RegisterSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "invalid_client_metadata", error_description: parsed.error.message },
          400,
        );
      }

      for (const uri of parsed.data.redirect_uris) {
        if (!isValidRedirectUri(uri)) {
          return c.json(
            { error: "invalid_redirect_uri", error_description: `Invalid redirect URI: ${uri}` },
            400,
          );
        }
      }

      const clientId = `mcp_${randomToken(16)}`;
      const needsSecret = parsed.data.token_endpoint_auth_method !== "none";
      const clientSecret = needsSecret ? randomToken(24) : null;
      const client: RegisteredClient = {
        client_id: clientId,
        client_secret: clientSecret,
        client_name: parsed.data.client_name,
        redirect_uris: parsed.data.redirect_uris,
        grant_types: parsed.data.grant_types,
        response_types: parsed.data.response_types,
        token_endpoint_auth_method: parsed.data.token_endpoint_auth_method,
        created_at: Date.now(),
      };
      this.clients.set(clientId, client);
      this.saveState();

      return c.json(
        {
          client_id: client.client_id,
          ...(client.client_secret ? { client_secret: client.client_secret } : {}),
          client_name: client.client_name,
          redirect_uris: client.redirect_uris,
          grant_types: client.grant_types,
          response_types: client.response_types,
          token_endpoint_auth_method: client.token_endpoint_auth_method,
          client_id_issued_at: Math.floor(client.created_at / 1000),
        },
        201,
      );
    });

    // GET /oauth/authorize — render consent page
    router.get("/oauth/authorize", (c) => {
      const clientId = c.req.query("client_id") || "";
      const redirectUri = c.req.query("redirect_uri") || "";
      const responseType = c.req.query("response_type") || "";
      const codeChallenge = c.req.query("code_challenge") || "";
      const codeChallengeMethod = c.req.query("code_challenge_method") || "S256";
      const state = c.req.query("state") || "";
      const scope = c.req.query("scope") || "mcp:tools";
      const resource = c.req.query("resource") || undefined;

      const client = this.clients.get(clientId);
      if (!client) {
        return this.authErrorPage(c, "Unknown client_id");
      }
      if (!redirectUri || !matchRedirectUri(client.redirect_uris, redirectUri)) {
        return this.authErrorPage(c, "Invalid redirect_uri");
      }
      if (responseType !== "code") {
        return this.authErrorPage(c, "Unsupported response_type (only 'code' supported)");
      }
      if (!codeChallenge || codeChallengeMethod !== "S256") {
        return this.authErrorPage(c, "PKCE with S256 code_challenge is required");
      }

      const parsedReqUrl = new URL(c.req.url);
      const returnTo = `${parsedReqUrl.pathname}${parsedReqUrl.search}`;
      const browserSession = this.getBrowserSession?.(c) ?? { authenticated: false };

      if (!browserSession.authenticated && !this.allowPassword && this.externalIdp?.enabled) {
        return c.redirect(`/auth/idp/login?return_to=${encodeURIComponent(returnTo)}`, 302);
      }

      const csrf = randomToken(16);
      const consent: PendingConsent = {
        client_id: clientId,
        client_name: client.client_name,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        state,
        scope,
        resource,
        expires_at: Date.now() + PENDING_AUTH_TTL_MS,
      };
      this.pendingConsents.set(csrf, consent);

      const userLabel = browserSession.authenticated
        ? browserSession.user?.email ||
          browserSession.user?.name ||
          browserSession.user?.username ||
          browserSession.user?.sub ||
          "SSO"
        : undefined;

      // No form-action 'self' so browser allows 302 callback redirect to client redirect_uri
      c.header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      );
      c.header("Cache-Control", "no-store");
      return c.html(this.consentPage(c, csrf, consent, { authenticatedUser: userLabel, returnTo }));
    });

    // POST /oauth/authorize — process consent decision
    router.post("/oauth/authorize", async (c) => {
      const form = await this.parseTokenBody(c);
      const csrf = form.csrf || "";
      const decision = form.decision || "";
      const submittedPassword = form.password || "";

      const consent = this.pendingConsents.get(csrf);
      if (!consent || consent.expires_at <= Date.now()) {
        this.pendingConsents.delete(csrf);
        return this.authErrorPage(c, "Authorization session expired. Please retry.");
      }

      const redirectTarget = new URL(consent.redirect_uri);
      if (decision !== "approve") {
        this.pendingConsents.delete(csrf);
        redirectTarget.searchParams.set("error", "access_denied");
        if (consent.state) redirectTarget.searchParams.set("state", consent.state);
        return c.redirect(redirectTarget.toString(), 302);
      }

      const browserSession = this.getBrowserSession?.(c) ?? { authenticated: false };
      if (!browserSession.authenticated) {
        if (!this.allowPassword || !timingSafeEqualStr(submittedPassword, this.password)) {
          c.header(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          );
          return c.html(
            this.consentPage(c, csrf, consent, {
              error: this.allowPassword ? "wrong" : "sso_required",
            }),
            401,
          );
        }
      }

      this.pendingConsents.delete(csrf);
      const code = randomToken(24);
      this.authCodes.set(code, {
        client_id: consent.client_id,
        redirect_uri: consent.redirect_uri,
        code_challenge: consent.code_challenge,
        scope: consent.scope,
        resource: consent.resource,
        expires_at: Date.now() + AUTH_CODE_TTL_MS,
      });

      redirectTarget.searchParams.set("code", code);
      if (consent.state) redirectTarget.searchParams.set("state", consent.state);
      return c.redirect(redirectTarget.toString(), 302);
    });

    // POST /oauth/token — authorization_code + refresh_token
    router.post("/oauth/token", async (c) => {
      const form = await this.parseTokenBody(c);
      const grantType = form.grant_type || "";

      // Extract optional Basic auth client credentials
      let clientId = form.client_id || "";
      let clientSecret = form.client_secret || "";
      const authHeader = c.req.header("authorization") || "";
      if (authHeader.startsWith("Basic ")) {
        const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
        const sep = decoded.indexOf(":");
        if (sep !== -1) {
          clientId = clientId || decoded.slice(0, sep);
          clientSecret = clientSecret || decoded.slice(sep + 1);
        }
      }

      c.header("Cache-Control", "no-store");

      if (grantType === "authorization_code") {
        const code = form.code || "";
        const redirectUri = form.redirect_uri || "";
        const codeVerifier = form.code_verifier || "";

        const record = this.authCodes.get(code);
        this.authCodes.delete(code);
        if (!record || record.expires_at <= Date.now()) {
          return c.json(
            { error: "invalid_grant", error_description: "Invalid or expired code" },
            400,
          );
        }
        if (clientId && record.client_id !== clientId) {
          return c.json({ error: "invalid_grant", error_description: "Client mismatch" }, 400);
        }
        if (redirectUri && record.redirect_uri !== redirectUri) {
          return c.json(
            { error: "invalid_grant", error_description: "Redirect URI mismatch" },
            400,
          );
        }

        const client = this.clients.get(record.client_id);
        if (client?.client_secret && !timingSafeEqualStr(clientSecret, client.client_secret)) {
          return c.json({ error: "invalid_client" }, 401);
        }

        const expectedChallenge = sha256Base64Url(codeVerifier);
        if (!codeVerifier || !timingSafeEqualStr(expectedChallenge, record.code_challenge)) {
          return c.json(
            { error: "invalid_grant", error_description: "PKCE verification failed" },
            400,
          );
        }

        const accessToken = randomToken(32);
        const refreshToken = randomToken(32);
        const now = Date.now();
        this.accessTokens.set(accessToken, {
          client_id: record.client_id,
          scope: record.scope,
          resource: record.resource,
          expires_at: now + this.accessTokenTtlSec * 1000,
        });
        this.refreshTokens.set(refreshToken, {
          client_id: record.client_id,
          scope: record.scope,
          resource: record.resource,
          expires_at: now + this.refreshTokenTtlSec * 1000,
        });
        this.saveState();

        return c.json({
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: this.accessTokenTtlSec,
          refresh_token: refreshToken,
          scope: record.scope,
        });
      }

      if (grantType === "refresh_token") {
        const refreshToken = form.refresh_token || "";
        const record = this.refreshTokens.get(refreshToken);
        if (!record || record.expires_at <= Date.now()) {
          this.refreshTokens.delete(refreshToken);
          return c.json(
            { error: "invalid_grant", error_description: "Invalid or expired refresh_token" },
            400,
          );
        }
        if (clientId && record.client_id !== clientId) {
          return c.json({ error: "invalid_grant", error_description: "Client mismatch" }, 400);
        }

        // Reuse and slide-extend the existing refresh token instead of strictly rotating it.
        // Multi-session MCP clients (e.g. Gemini) may issue concurrent refresh requests with the
        // same refresh_token; deleting it immediately causes the second request to fail with
        // invalid_grant and drops the connector authorization.
        const nextAccess = randomToken(32);
        const now = Date.now();
        this.accessTokens.set(nextAccess, {
          client_id: record.client_id,
          scope: record.scope,
          resource: record.resource,
          expires_at: now + this.accessTokenTtlSec * 1000,
        });
        this.refreshTokens.set(refreshToken, {
          client_id: record.client_id,
          scope: record.scope,
          resource: record.resource,
          expires_at: now + this.refreshTokenTtlSec * 1000,
        });
        this.saveState();

        return c.json({
          access_token: nextAccess,
          token_type: "Bearer",
          expires_in: this.accessTokenTtlSec,
          refresh_token: refreshToken,
          scope: record.scope,
        });
      }

      return c.json({ error: "unsupported_grant_type" }, 400);
    });

    // POST /oauth/revoke — RFC 7009
    router.post("/oauth/revoke", async (c) => {
      const form = await this.parseTokenBody(c);
      const token = form.token || "";
      if (token) {
        this.accessTokens.delete(token);
        this.refreshTokens.delete(token);
        this.saveState();
      }
      return c.body(null, 200);
    });

    return router;
  }
}
