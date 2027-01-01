import { MAX_OAUTH_REGISTER_BODY_BYTES } from "../../src/hub/enroll-core.ts";
import { pickPrefs, renderConsentPage, renderMessagePage } from "../../src/ui/templates.ts";
import {
  htmlResponse,
  jsonResponse,
  randomUrlSafe,
  readBodyLimited,
  sha256Base64Url,
  sha256Hex,
  timingSafeEqualStr,
} from "./utils.mjs";

const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const CSRF_TTL_MS = 10 * 60 * 1000;
const DEFAULT_OAUTH_CLIENT_LIMIT = 100;
const MAX_OAUTH_CLIENT_LIMIT = 1000;
const MAX_REDIRECT_URIS = 8;
const MAX_REDIRECT_URI_LENGTH = 2048;
const NO_STORE = { "Cache-Control": "no-store" };

function prefsOf(request) {
  return pickPrefs(request.headers.get("accept-language"), request.headers.get("cookie"));
}

export class WorkerOAuthProvider {
  constructor({ sql, env, writeAudit, externalIdp = null, getBrowserSession = null }) {
    this.sql = sql;
    this.env = env;
    this.writeAudit = writeAudit;
    this.externalIdp = externalIdp;
    this.getBrowserSession = getBrowserSession;
    this.allowPassword = Boolean(env.OAUTH_PASSWORD || !this.externalIdp?.enabled);
    this.enabled = env.OAUTH_ENABLED !== "0";
    this.dynamicRegistrationEnabled = this.enabled && env.OAUTH_DYNAMIC_REGISTRATION !== "0";
    const clientLimit = Number(env.OAUTH_MAX_CLIENTS);
    this.clientLimit = Number.isInteger(clientLimit) && clientLimit > 0
      ? Math.min(clientLimit, MAX_OAUTH_CLIENT_LIMIT)
      : DEFAULT_OAUTH_CLIENT_LIMIT;
    this.registrationClientCount = null;
    this.publicUrl = env.PUBLIC_URL ? String(env.PUBLIC_URL).replace(/\/+$/, "") : null;
    this.accessTtlSec = Math.max(60, Number(env.OAUTH_TOKEN_TTL || 3600));
    this.refreshTtlSec = Math.max(300, Number(env.OAUTH_REFRESH_TTL || 30 * 24 * 3600));
    this.password = env.OAUTH_PASSWORD ? String(env.OAUTH_PASSWORD) : "";

    this._initSchema();
    this._seedStaticClient();
  }

  _initSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret TEXT,
        client_name TEXT,
        alias TEXT,
        redirect_uris TEXT NOT NULL,
        grant_types TEXT NOT NULL,
        response_types TEXT NOT NULL,
        token_endpoint_auth_method TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        request_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS oauth_auth_codes (
        code TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        scope TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL,
        resource TEXT,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_csrf (
        token TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_access_tokens (
        token_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT,
        expires_at INTEGER NOT NULL
      );
    `);
    for (const stmt of [
      "ALTER TABLE oauth_clients ADD COLUMN alias TEXT",
      "ALTER TABLE oauth_clients ADD COLUMN last_used_at INTEGER",
      "ALTER TABLE oauth_clients ADD COLUMN request_count INTEGER NOT NULL DEFAULT 0",
    ]) {
      try {
        this.sql.exec(stmt);
      } catch {
        // column already exists
      }
    }
  }

  _seedStaticClient() {
    const clientId = this.env.OAUTH_CLIENT_ID;
    if (!clientId) return;
    const redirectUris = String(this.env.OAUTH_REDIRECT_URIS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const clientSecret = this.env.OAUTH_CLIENT_SECRET || null;
    this.sql.exec(
      `INSERT INTO oauth_clients
       (client_id, client_secret, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO UPDATE SET
         client_secret = excluded.client_secret,
         redirect_uris = excluded.redirect_uris,
         token_endpoint_auth_method = excluded.token_endpoint_auth_method`,
      clientId,
      clientSecret,
      "Configured Static Client",
      JSON.stringify(redirectUris),
      JSON.stringify(["authorization_code", "refresh_token"]),
      JSON.stringify(["code"]),
      clientSecret ? "client_secret_post" : "none",
      Date.now()
    );
  }

  getOrigin(request) {
    if (this.publicUrl) return this.publicUrl;
    const url = new URL(request.url);
    return `${url.protocol}//${url.host}`;
  }

  getWwwAuthenticateHeader(request) {
    const origin = this.getOrigin(request);
    return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
  }

  _pruneExpired() {
    const now = Date.now();
    this.sql.exec("DELETE FROM oauth_auth_codes WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM oauth_csrf WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM oauth_access_tokens WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM oauth_refresh_tokens WHERE expires_at <= ?", now);
  }

  getStats() {
    this._pruneExpired();
    const count = (table) => {
      const row = this.sql.exec(`SELECT COUNT(*) AS c FROM ${table}`).toArray()[0];
      return Number(row?.c || 0);
    };
    return {
      enabled: this.enabled,
      publicUrl: this.publicUrl,
      passwordConfigured: Boolean(this.password),
      registeredClients: count("oauth_clients"),
      activeAccessTokens: count("oauth_access_tokens"),
      activeRefreshTokens: count("oauth_refresh_tokens"),
    };
  }

  listClients() {
    this._pruneExpired();
    const accessCounts = new Map();
    for (const row of this.sql
      .exec("SELECT client_id, COUNT(*) AS c FROM oauth_access_tokens GROUP BY client_id")
      .toArray()) {
      accessCounts.set(row.client_id, Number(row.c || 0));
    }
    const refreshCounts = new Map();
    for (const row of this.sql
      .exec("SELECT client_id, COUNT(*) AS c FROM oauth_refresh_tokens GROUP BY client_id")
      .toArray()) {
      refreshCounts.set(row.client_id, Number(row.c || 0));
    }
    const staticId = this.env.OAUTH_CLIENT_ID || null;
    const clients = this.sql
      .exec(
        "SELECT client_id, client_name, alias, redirect_uris, created_at, last_used_at, request_count FROM oauth_clients"
      )
      .toArray()
      .map((r) => {
        let redirectUris = [];
        try {
          const parsed = JSON.parse(r.redirect_uris || "[]");
          if (Array.isArray(parsed)) redirectUris = parsed;
        } catch {
          redirectUris = [];
        }
        const activeAccess = accessCounts.get(r.client_id) || 0;
        const activeRefresh = refreshCounts.get(r.client_id) || 0;
        const createdRaw = Number(r.created_at || 0);
        // Static client stores ms, DCR stores seconds — normalize to ms.
        const createdAt = createdRaw > 0 && createdRaw < 1e12 ? createdRaw * 1000 : createdRaw || null;
        const lastUsedAt = r.last_used_at != null ? Number(r.last_used_at) : null;
        return {
          client_id: r.client_id,
          client_name: r.client_name || r.client_id,
          alias: r.alias || null,
          redirect_uris: redirectUris,
          created_at: createdAt,
          last_used_at: lastUsedAt && Number.isFinite(lastUsedAt) ? lastUsedAt : null,
          request_count: Number(r.request_count || 0),
          is_static: Boolean(staticId && r.client_id === staticId),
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

  updateClientAlias(clientId, rawAlias) {
    const id = String(clientId || "").trim();
    const client = id ? this._getClient(id) : null;
    if (!client) {
      return { ok: false, status: 404, error: "OAuth client not found." };
    }
    if (rawAlias !== null && rawAlias !== undefined && typeof rawAlias !== "string") {
      return { ok: false, status: 400, error: "Alias must be a string or null." };
    }
    const trimmed = typeof rawAlias === "string" ? rawAlias.trim() : "";
    if (trimmed.length > 120) {
      return { ok: false, status: 400, error: "Alias must be at most 120 characters." };
    }
    const normalized = trimmed || null;
    this.sql.exec("UPDATE oauth_clients SET alias = ? WHERE client_id = ?", normalized, id);
    return {
      ok: true,
      client_id: id,
      client_name: client.client_name,
      alias: normalized,
    };
  }

  cleanupUnusedClients() {
    this._pruneExpired();
    const activeIds = new Set();
    for (const row of this.sql.exec("SELECT DISTINCT client_id FROM oauth_access_tokens").toArray()) {
      activeIds.add(row.client_id);
    }
    for (const row of this.sql.exec("SELECT DISTINCT client_id FROM oauth_refresh_tokens").toArray()) {
      activeIds.add(row.client_id);
    }
    const staticId = this.env.OAUTH_CLIENT_ID || null;
    const removedIds = [];
    for (const row of this.sql.exec("SELECT client_id FROM oauth_clients").toArray()) {
      const id = row.client_id;
      if (staticId && id === staticId) continue;
      if (activeIds.has(id)) continue;
      this.sql.exec("DELETE FROM oauth_auth_codes WHERE client_id = ?", id);
      this.sql.exec("DELETE FROM oauth_clients WHERE client_id = ?", id);
      removedIds.push(id);
      if (this.registrationClientCount !== null && this.registrationClientCount > 0) {
        this.registrationClientCount -= 1;
      }
    }
    return {
      ok: true,
      removed_count: removedIds.length,
      removed_client_ids: removedIds,
    };
  }

  revokeClient(clientId) {
    const id = String(clientId || "").trim();
    if (!id || !this._getClient(id)) {
      return { ok: false, status: 404, error: "OAuth client not found." };
    }
    this._pruneExpired();
    const accessRow = this.sql
      .exec("SELECT COUNT(*) AS c FROM oauth_access_tokens WHERE client_id = ?", id)
      .toArray()[0];
    const refreshRow = this.sql
      .exec("SELECT COUNT(*) AS c FROM oauth_refresh_tokens WHERE client_id = ?", id)
      .toArray()[0];
    const revokedAccess = Number(accessRow?.c || 0);
    const revokedRefresh = Number(refreshRow?.c || 0);

    this.sql.exec("DELETE FROM oauth_access_tokens WHERE client_id = ?", id);
    this.sql.exec("DELETE FROM oauth_refresh_tokens WHERE client_id = ?", id);
    this.sql.exec("DELETE FROM oauth_auth_codes WHERE client_id = ?", id);

    const staticId = this.env.OAUTH_CLIENT_ID || null;
    const removedClient = !(staticId && id === staticId);
    if (removedClient) {
      this.sql.exec("DELETE FROM oauth_clients WHERE client_id = ?", id);
      if (this.registrationClientCount !== null && this.registrationClientCount > 0) {
        this.registrationClientCount -= 1;
      }
    }
    return {
      ok: true,
      client_id: id,
      removed_client: removedClient,
      revoked_access_tokens: revokedAccess,
      revoked_refresh_tokens: revokedRefresh,
    };
  }

  async validateAccessToken(request, { recordUsage = true } = {}) {
    if (!this.enabled) return null;
    const auth = request.headers.get("authorization") || "";
    if (!auth.startsWith("Bearer ")) return null;
    const raw = auth.slice(7).trim();
    if (!raw) return null;
    const hash = await sha256Hex(raw);
    const rows = this.sql
      .exec(
        `SELECT t.expires_at, t.client_id, c.client_name, c.alias
         FROM oauth_access_tokens t
         LEFT JOIN oauth_clients c ON c.client_id = t.client_id
         WHERE t.token_hash = ?`,
        hash
      )
      .toArray();
    if (rows.length === 0) return null;
    const row = rows[0];
    if (Number(row.expires_at) <= Date.now()) {
      this.sql.exec("DELETE FROM oauth_access_tokens WHERE token_hash = ?", hash);
      return null;
    }
    if (recordUsage) {
      this.sql.exec(
        "UPDATE oauth_clients SET last_used_at = ?, request_count = COALESCE(request_count, 0) + 1 WHERE client_id = ?",
        Date.now(),
        row.client_id
      );
    }
    return {
      auth_type: "oauth",
      client_id: row.client_id,
      client_name: row.client_name || row.client_id,
      alias: row.alias || null,
    };
  }

  _getClient(clientId) {
    const rows = this.sql.exec("SELECT * FROM oauth_clients WHERE client_id = ?", clientId).toArray();
    if (rows.length === 0) return null;
    const r = rows[0];
    const lastUsedAt = r.last_used_at != null ? Number(r.last_used_at) : null;
    return {
      client_id: r.client_id,
      client_secret: r.client_secret || null,
      client_name: r.client_name || "MCP Client",
      alias: r.alias || null,
      last_used_at: lastUsedAt && Number.isFinite(lastUsedAt) ? lastUsedAt : null,
      request_count: Number(r.request_count || 0),
      redirect_uris: JSON.parse(r.redirect_uris || "[]"),
      grant_types: JSON.parse(r.grant_types || "[]"),
      response_types: JSON.parse(r.response_types || "[]"),
      token_endpoint_auth_method: r.token_endpoint_auth_method || "none",
    };
  }

  async handleRequest(request, url) {
    if (!this.enabled) return null;
    const { pathname } = url;

    if (
      (pathname === "/.well-known/oauth-protected-resource" ||
        pathname === "/.well-known/oauth-protected-resource/mcp") &&
      request.method === "GET"
    ) {
      const origin = this.getOrigin(request);
      return jsonResponse({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: ["mcp:tools"],
        bearer_methods_supported: ["header"],
      });
    }

    if (pathname === "/.well-known/oauth-authorization-server" && request.method === "GET") {
      const origin = this.getOrigin(request);
      return jsonResponse({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        ...(this.dynamicRegistrationEnabled ? { registration_endpoint: `${origin}/oauth/register` } : {}),
        revocation_endpoint: `${origin}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        scopes_supported: ["mcp:tools"],
      });
    }

    if (pathname === "/oauth/register" && request.method === "POST") {
      if (!this.dynamicRegistrationEnabled) {
        return jsonResponse({ error: "registration_disabled" }, 404, NO_STORE);
      }
      return this._handleRegister(request);
    }

    if (pathname === "/oauth/authorize" && request.method === "GET") {
      return this._handleAuthorizeGet(request, url);
    }

    if (pathname === "/oauth/authorize" && request.method === "POST") {
      return this._handleAuthorizePost(request);
    }

    if (pathname === "/oauth/token" && request.method === "POST") {
      return this._handleToken(request);
    }

    if (pathname === "/oauth/revoke" && request.method === "POST") {
      return this._handleRevoke(request);
    }

    return null;
  }

  async _handleRegister(request) {
    let body;
    try {
      const raw = await readBodyLimited(request, MAX_OAUTH_REGISTER_BODY_BYTES);
      if (raw === null) {
        return jsonResponse({ error: "invalid_client_metadata", error_description: "Registration body is too large" }, 413, NO_STORE);
      }
      body = JSON.parse(raw);
    } catch {
      return jsonResponse({ error: "invalid_client_metadata", error_description: "Invalid JSON body" }, 400, NO_STORE);
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "invalid_client_metadata", error_description: "Registration metadata must be an object" }, 400, NO_STORE);
    }
    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS ||
        redirectUris.some((uri) => typeof uri !== "string" || uri.length > MAX_REDIRECT_URI_LENGTH)) {
      return jsonResponse({ error: "invalid_redirect_uri", error_description: "Provide one to eight redirect URIs of at most 2048 characters each" }, 400, NO_STORE);
    }
    for (const uri of redirectUris) {
      let parsed;
      try {
        parsed = new URL(uri);
      } catch {
        return jsonResponse({ error: "invalid_redirect_uri", error_description: `Invalid URI: ${uri}` }, 400);
      }
      const isHttps = parsed.protocol === "https:";
      const isLoopback =
        parsed.protocol === "http:" &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]");
      if (!isHttps && !isLoopback) {
        return jsonResponse({ error: "invalid_redirect_uri", error_description: "redirect_uri must be https or localhost" }, 400);
      }
    }

    const authMethod = body.token_endpoint_auth_method ?? "none";
    const validMetadataList = (value) =>
      value === undefined || (Array.isArray(value) && value.length <= 8 &&
        value.every((item) => typeof item === "string" && item.length <= 64));
    if (!["none", "client_secret_post", "client_secret_basic"].includes(authMethod) ||
        (body.client_name !== undefined && typeof body.client_name !== "string") ||
        !validMetadataList(body.grant_types) || !validMetadataList(body.response_types)) {
      return jsonResponse({ error: "invalid_client_metadata" }, 400, NO_STORE);
    }

    // One DO owns this registry. Load at most the first clientLimit rows once per
    // instance. Keep the limit check, INSERT and count update synchronous.
    if (this.registrationClientCount === null) {
      const [{ c }] = this.sql.exec(
        "SELECT COUNT(*) AS c FROM (SELECT 1 FROM oauth_clients LIMIT ?)",
        this.clientLimit
      ).toArray();
      this.registrationClientCount = Number(c);
    }
    if (this.registrationClientCount >= this.clientLimit) {
      return jsonResponse({ error: "temporarily_unavailable", error_description: "OAuth client registry is full; contact the hub operator" }, 429, NO_STORE);
    }
    const clientId = `mcp_${randomUrlSafe(18)}`;
    const clientSecret = authMethod === "none" ? null : randomUrlSafe(24);
    const clientName = String(body.client_name || "MCP Client").slice(0, 120);
    const grantTypes = Array.isArray(body.grant_types) ? body.grant_types : ["authorization_code", "refresh_token"];
    const responseTypes = Array.isArray(body.response_types) ? body.response_types : ["code"];
    const createdAt = Math.floor(Date.now() / 1000);

    this.sql.exec(
      `INSERT INTO oauth_clients
       (client_id, client_secret, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      clientId,
      clientSecret,
      clientName,
      JSON.stringify(redirectUris),
      JSON.stringify(grantTypes),
      JSON.stringify(responseTypes),
      authMethod,
      Date.now()
    );

    this.registrationClientCount++;
    this.writeAudit?.({ event: "oauth_client_registered", client_id: clientId, client_name: clientName });

    const resp = {
      client_id: clientId,
      client_id_issued_at: createdAt,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: authMethod,
    };
    if (clientSecret) resp.client_secret = clientSecret;
    return jsonResponse(resp, 201, NO_STORE);
  }

  _validateAuthorizeParams(params) {
    const clientId = params.get("client_id") || "";
    const redirectUri = params.get("redirect_uri") || "";
    const responseType = params.get("response_type") || "";
    const codeChallenge = params.get("code_challenge") || "";
    const codeChallengeMethod = params.get("code_challenge_method") || "S256";
    const state = params.get("state") || "";
    const scope = params.get("scope") || "mcp:tools";
    const resource = params.get("resource") || "";

    const client = this._getClient(clientId);
    if (!client) return { error: "Unknown client_id" };
    if (client.redirect_uris.length > 0 && !client.redirect_uris.includes(redirectUri)) {
      return { error: "Unregistered redirect_uri" };
    }
    if (responseType !== "code") return { error: "Unsupported response_type (expected 'code')" };
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      return { error: "PKCE S256 code_challenge is required" };
    }
    return { client, clientId, redirectUri, codeChallenge, codeChallengeMethod, state, scope, resource };
  }

  _consentPage(request, v, csrfToken, error, session = { authenticated: false }, returnTo = "/") {
    const userLabel = session.authenticated
      ? session.user?.email || session.user?.name || session.user?.username || session.user?.sub || "SSO"
      : undefined;
    const effectiveError =
      !this.password && !this.externalIdp?.enabled ? "no_password" : error;
    return htmlResponse(
      renderConsentPage({
        ...prefsOf(request),
        clientName: v.client.client_name,
        redirectUri: v.redirectUri,
        fields: {
          csrf_token: csrfToken,
          client_id: v.clientId,
          redirect_uri: v.redirectUri,
          response_type: "code",
          code_challenge: v.codeChallenge,
          code_challenge_method: v.codeChallengeMethod,
          state: v.state,
          scope: v.scope,
          resource: v.resource,
        },
        error: effectiveError,
        idpName: this.externalIdp?.enabled ? this.externalIdp.displayName : undefined,
        allowPassword: this.allowPassword,
        authenticatedUser: userLabel,
        returnTo,
      })
    );
  }

  _authErrorPage(request, reason) {
    return htmlResponse(renderMessagePage({ ...prefsOf(request), kind: "auth_error", reason }), 400);
  }

  async _handleAuthorizeGet(request, url) {
    this._pruneExpired();
    const v = this._validateAuthorizeParams(url.searchParams);
    if (v.error) {
      return this._authErrorPage(request, v.error);
    }
    const returnTo = `${url.pathname}${url.search}`;
    const session = this.getBrowserSession ? await this.getBrowserSession(request) : { authenticated: false };
    if (!session.authenticated && !this.allowPassword && this.externalIdp?.enabled) {
      return Response.redirect(
        new URL(`/auth/idp/login?return_to=${encodeURIComponent(returnTo)}`, url).toString(),
        302
      );
    }
    const csrfToken = randomUrlSafe(24);
    this.sql.exec("INSERT INTO oauth_csrf (token, expires_at) VALUES (?, ?)", csrfToken, Date.now() + CSRF_TTL_MS);
    return this._consentPage(request, v, csrfToken, undefined, session, returnTo);
  }

  async _handleAuthorizePost(request) {
    this._pruneExpired();
    const raw = await request.text();
    const form = new URLSearchParams(raw);
    const v = this._validateAuthorizeParams(form);
    if (v.error) {
      return this._authErrorPage(request, v.error);
    }

    const csrfToken = form.get("csrf_token") || "";
    const csrfRows = this.sql.exec("SELECT expires_at FROM oauth_csrf WHERE token = ?", csrfToken).toArray();
    if (csrfRows.length === 0 || Number(csrfRows[0].expires_at) <= Date.now()) {
      const nextCsrf = randomUrlSafe(24);
      this.sql.exec("INSERT INTO oauth_csrf (token, expires_at) VALUES (?, ?)", nextCsrf, Date.now() + CSRF_TTL_MS);
      return this._consentPage(request, v, nextCsrf, "expired");
    }
    this.sql.exec("DELETE FROM oauth_csrf WHERE token = ?", csrfToken);

    const redirect = new URL(v.redirectUri);
    if (form.get("decision") === "deny") {
      redirect.searchParams.set("error", "access_denied");
      if (v.state) redirect.searchParams.set("state", v.state);
      return Response.redirect(redirect.toString(), 302);
    }

    const session = this.getBrowserSession ? await this.getBrowserSession(request) : { authenticated: false };
    if (!session.authenticated) {
      const submittedPassword = form.get("password") || "";
      if (!this.allowPassword || !this.password || !timingSafeEqualStr(submittedPassword, this.password)) {
        const nextCsrf = randomUrlSafe(24);
        this.sql.exec("INSERT INTO oauth_csrf (token, expires_at) VALUES (?, ?)", nextCsrf, Date.now() + CSRF_TTL_MS);
        this.writeAudit?.({ event: "oauth_authorize_denied_bad_password", client_id: v.clientId });
        return this._consentPage(request, v, nextCsrf, this.allowPassword ? "wrong" : "sso_required", session);
      }
    }

    const code = randomUrlSafe(32);
    this.sql.exec(
      `INSERT INTO oauth_auth_codes
       (code, client_id, redirect_uri, scope, code_challenge, code_challenge_method, resource, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      code,
      v.clientId,
      v.redirectUri,
      v.scope,
      v.codeChallenge,
      v.codeChallengeMethod,
      v.resource || null,
      Date.now() + AUTH_CODE_TTL_MS
    );

    this.writeAudit?.({
      event: "oauth_authorize_approved",
      client_id: v.clientId,
      client_name: v.client.client_name,
      ...(v.client.alias ? { client_alias: v.client.alias } : {}),
    });

    redirect.searchParams.set("code", code);
    if (v.state) redirect.searchParams.set("state", v.state);
    return Response.redirect(redirect.toString(), 302);
  }

  _extractClientCredentials(request, form) {
    let clientId = form.get("client_id") || "";
    let clientSecret = form.get("client_secret") || "";
    const auth = request.headers.get("authorization") || "";
    if (auth.startsWith("Basic ")) {
      try {
        const decoded = atob(auth.slice(6).trim());
        const idx = decoded.indexOf(":");
        if (idx !== -1) {
          clientId = decodeURIComponent(decoded.slice(0, idx));
          clientSecret = decodeURIComponent(decoded.slice(idx + 1));
        }
      } catch {
        // ignore
      }
    }
    return { clientId, clientSecret };
  }

  async _issueTokens({ clientId, scope, resource }) {
    const accessToken = randomUrlSafe(32);
    const refreshToken = randomUrlSafe(36);
    const accessHash = await sha256Hex(accessToken);
    const refreshHash = await sha256Hex(refreshToken);
    const now = Date.now();

    this.sql.exec(
      `INSERT INTO oauth_access_tokens (token_hash, client_id, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?)`,
      accessHash,
      clientId,
      scope,
      resource || null,
      now + this.accessTtlSec * 1000
    );
    this.sql.exec(
      `INSERT INTO oauth_refresh_tokens (token_hash, client_id, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?)`,
      refreshHash,
      clientId,
      scope,
      resource || null,
      now + this.refreshTtlSec * 1000
    );

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: this.accessTtlSec,
      refresh_token: refreshToken,
      scope,
    };
  }

  async _handleToken(request) {
    this._pruneExpired();
    const contentType = (request.headers.get("content-type") || "").toLowerCase();
    let form;
    if (contentType.includes("application/json")) {
      try {
        const obj = await request.json();
        form = new URLSearchParams(obj);
      } catch {
        return jsonResponse({ error: "invalid_request" }, 400);
      }
    } else {
      form = new URLSearchParams(await request.text());
    }

    const grantType = form.get("grant_type") || "";
    const { clientId, clientSecret } = this._extractClientCredentials(request, form);

    if (grantType === "authorization_code") {
      const code = form.get("code") || "";
      const redirectUri = form.get("redirect_uri") || "";
      const codeVerifier = form.get("code_verifier") || "";

      const rows = this.sql.exec("SELECT * FROM oauth_auth_codes WHERE code = ?", code).toArray();
      if (rows.length === 0) {
        return jsonResponse({ error: "invalid_grant", error_description: "Invalid or expired authorization code" }, 400);
      }
      const record = rows[0];
      this.sql.exec("DELETE FROM oauth_auth_codes WHERE code = ?", code);

      if (Number(record.expires_at) <= Date.now()) {
        return jsonResponse({ error: "invalid_grant", error_description: "Authorization code expired" }, 400);
      }
      if (clientId && record.client_id !== clientId) {
        return jsonResponse({ error: "invalid_grant", error_description: "client_id mismatch" }, 400);
      }
      if (record.redirect_uri !== redirectUri) {
        return jsonResponse({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, 400);
      }

      const client = this._getClient(record.client_id);
      if (client?.client_secret && !timingSafeEqualStr(clientSecret, client.client_secret)) {
        return jsonResponse({ error: "invalid_client", error_description: "Invalid client_secret" }, 401);
      }

      const expectedChallenge = await sha256Base64Url(codeVerifier);
      if (!codeVerifier || !timingSafeEqualStr(expectedChallenge, record.code_challenge)) {
        return jsonResponse({ error: "invalid_grant", error_description: "PKCE verification failed" }, 400);
      }

      const tokens = await this._issueTokens({
        clientId: record.client_id,
        scope: record.scope,
        resource: record.resource,
      });
      this.writeAudit?.({
        event: "oauth_token_issued",
        grant_type: grantType,
        client_id: record.client_id,
        client_name: client?.client_name || record.client_id,
        ...(client?.alias ? { client_alias: client.alias } : {}),
      });
      return jsonResponse(tokens, 200, { "Cache-Control": "no-store" });
    }

    if (grantType === "refresh_token") {
      const refreshToken = form.get("refresh_token") || "";
      if (!refreshToken) {
        return jsonResponse({ error: "invalid_request", error_description: "refresh_token is required" }, 400);
      }
      const hash = await sha256Hex(refreshToken);
      const rows = this.sql.exec("SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?", hash).toArray();
      if (rows.length === 0) {
        return jsonResponse({ error: "invalid_grant", error_description: "Invalid refresh_token" }, 400);
      }
      const record = rows[0];
      this.sql.exec("DELETE FROM oauth_refresh_tokens WHERE token_hash = ?", hash);

      if (Number(record.expires_at) <= Date.now()) {
        return jsonResponse({ error: "invalid_grant", error_description: "refresh_token expired" }, 400);
      }
      if (clientId && record.client_id !== clientId) {
        return jsonResponse({ error: "invalid_grant", error_description: "client_id mismatch" }, 400);
      }
      const client = this._getClient(record.client_id);
      if (client?.client_secret && !timingSafeEqualStr(clientSecret, client.client_secret)) {
        return jsonResponse({ error: "invalid_client", error_description: "Invalid client_secret" }, 401);
      }

      const tokens = await this._issueTokens({
        clientId: record.client_id,
        scope: record.scope,
        resource: record.resource,
      });
      this.writeAudit?.({
        event: "oauth_token_refreshed",
        client_id: record.client_id,
        client_name: client?.client_name || record.client_id,
        ...(client?.alias ? { client_alias: client.alias } : {}),
      });
      return jsonResponse(tokens, 200, { "Cache-Control": "no-store" });
    }

    return jsonResponse({ error: "unsupported_grant_type" }, 400);
  }

  async _handleRevoke(request) {
    const form = new URLSearchParams(await request.text());
    const token = form.get("token") || "";
    if (token) {
      const hash = await sha256Hex(token);
      this.sql.exec("DELETE FROM oauth_access_tokens WHERE token_hash = ?", hash);
      this.sql.exec("DELETE FROM oauth_refresh_tokens WHERE token_hash = ?", hash);
    }
    return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
  }
}
