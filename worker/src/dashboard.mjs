import { pickPrefs, renderDashboardPage, renderLoginPage } from "../../src/ui/templates.ts";
import {
  htmlResponse,
  jsonResponse,
  parseCookies,
  randomUrlSafe,
  readBodyLimited,
  sha256Hex,
  timingSafeEqualStr,
} from "./utils.mjs";

const SESSION_COOKIE = "host_repl_ui_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const NO_STORE = { "Cache-Control": "no-store" };

function adminJson(result) {
  if (!result.ok) {
    const { status = 400, ...body } = result;
    return jsonResponse(body, status, NO_STORE);
  }
  return jsonResponse(result, 200, NO_STORE);
}

function isSameOrigin(originHeader, expectedOrigin) {
  try {
    return new URL(originHeader).origin === expectedOrigin;
  } catch {
    return false;
  }
}

function prefsOf(request) {
  return pickPrefs(request.headers.get("accept-language"), request.headers.get("cookie"));
}

export class WorkerDashboardUI {
  constructor({
    sql,
    env,
    isBearerAuthorized,
    getFleetData,
    externalIdp = null,
    nodeAdmin = null,
    oauthAdmin = null,
  }) {
    this.sql = sql;
    this.env = env;
    this.isBearerAuthorized = isBearerAuthorized;
    this.getFleetData = getFleetData;
    this.externalIdp = externalIdp;
    this.nodeAdmin = nodeAdmin;
    this.oauthAdmin = oauthAdmin;
    this.oauthEnabled = env.OAUTH_ENABLED !== "0";
    this.password = env.OAUTH_PASSWORD
      ? String(env.OAUTH_PASSWORD)
      : env.HOST_REPL_TOKEN
        ? String(env.HOST_REPL_TOKEN).trim()
        : "";
    this.allowPassword = Boolean(this.password || !this.externalIdp?.enabled);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ui_sessions (
        token_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        user_json TEXT
      );
    `);
    try {
      this.sql.exec("ALTER TABLE ui_sessions ADD COLUMN user_json TEXT");
    } catch {
      // column already exists
    }
  }

  async getSession(request) {
    const cookies = parseCookies(request.headers.get("cookie"));
    const raw = cookies[SESSION_COOKIE];
    if (!raw) return { authenticated: false };
    const hash = await sha256Hex(raw);
    const rows = this.sql
      .exec("SELECT expires_at, user_json FROM ui_sessions WHERE token_hash = ?", hash)
      .toArray();
    if (rows.length === 0) return { authenticated: false };
    if (Number(rows[0].expires_at) <= Date.now()) {
      this.sql.exec("DELETE FROM ui_sessions WHERE token_hash = ?", hash);
      return { authenticated: false };
    }
    let user;
    if (rows[0].user_json) {
      try {
        user = JSON.parse(rows[0].user_json);
      } catch {
        // ignore
      }
    }
    return { authenticated: true, user };
  }

  async _isCookieAuthed(request) {
    return (await this.getSession(request)).authenticated;
  }

  async issueSessionCookie(url, user = null) {
    const raw = randomUrlSafe(32);
    const hash = await sha256Hex(raw);
    this.sql.exec("DELETE FROM ui_sessions WHERE expires_at <= ?", Date.now());
    this.sql.exec(
      "INSERT INTO ui_sessions (token_hash, expires_at, user_json) VALUES (?, ?, ?)",
      hash,
      Date.now() + SESSION_TTL_MS,
      user ? JSON.stringify(user) : null
    );
    const secure = url.protocol === "https:" ? "; Secure" : "";
    return `${SESSION_COOKIE}=${encodeURIComponent(raw)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`;
  }

  renderLoginError(request, errorMessage, status = 403) {
    return htmlResponse(
      renderLoginPage({
        ...prefsOf(request),
        errorMessage,
        oauthEnabled: this.oauthEnabled,
        idpName: this.externalIdp?.enabled ? this.externalIdp.displayName : undefined,
        allowPassword: this.allowPassword,
      }),
      status
    );
  }

  async _authorizeAdminApi(request, url, { mutating = false } = {}) {
    const bearerAuthed = await this.isBearerAuthorized(request);
    const cookieAuthed = bearerAuthed ? false : await this._isCookieAuthed(request);
    if (!bearerAuthed && !cookieAuthed) {
      return jsonResponse({ ok: false, error: "Unauthorized" }, 401, NO_STORE);
    }
    if (mutating && cookieAuthed && !bearerAuthed) {
      const origin = request.headers.get("origin");
      if (origin && !isSameOrigin(origin, url.origin)) {
        return jsonResponse({ ok: false, error: "Cross-origin request rejected." }, 403, NO_STORE);
      }
    }
    return null;
  }

  async _handleNodeAdmin(request, url) {
    if (!this.nodeAdmin) return null;
    const { pathname } = url;

    if (pathname === "/api/nodes" && request.method === "GET") {
      const denied = await this._authorizeAdminApi(request, url);
      if (denied) return denied;
      return jsonResponse(this.nodeAdmin.list(), 200, NO_STORE);
    }

    if (pathname === "/api/nodes" && request.method === "POST") {
      const denied = await this._authorizeAdminApi(request, url, { mutating: true });
      if (denied) return denied;
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "Invalid JSON body." }, 400, NO_STORE);
      }
      const result = await this.nodeAdmin.create(body);
      if (!result.ok) {
        const { status = 400, ...rest } = result;
        return jsonResponse(rest, status, NO_STORE);
      }
      return jsonResponse(result, 201, NO_STORE);
    }

    const match = pathname.match(/^\/api\/nodes\/([^/]+)(?:\/(approve|rotate-token|default))?$/);
    if (!match) return null;

    const [, rawId, action] = match;
    const isDelete = !action && request.method === "DELETE";
    const isPostAction = Boolean(action) && request.method === "POST";
    if (!isDelete && !isPostAction) return null;

    const denied = await this._authorizeAdminApi(request, url, { mutating: true });
    if (denied) return denied;

    let nodeId;
    try {
      nodeId = decodeURIComponent(rawId);
    } catch {
      return jsonResponse({ ok: false, error: "Invalid node id encoding." }, 400, NO_STORE);
    }

    if (isDelete) return adminJson(this.nodeAdmin.remove(nodeId));
    if (action === "approve") return adminJson(this.nodeAdmin.approve(nodeId));
    if (action === "rotate-token") return adminJson(await this.nodeAdmin.rotateToken(nodeId));
    if (action === "default") return adminJson(this.nodeAdmin.setDefault(nodeId));
    return null;
  }

  async handleRequest(request, url) {
    const { pathname } = url;
    const prefs = prefsOf(request);

    if (pathname === "/login" && request.method === "GET") {
      if (await this._isCookieAuthed(request)) {
        return Response.redirect(new URL("/", url).toString(), 302);
      }
      return htmlResponse(
        renderLoginPage({
          ...prefs,
          oauthEnabled: this.oauthEnabled,
          idpName: this.externalIdp?.enabled ? this.externalIdp.displayName : undefined,
          allowPassword: this.allowPassword,
        })
      );
    }

    if (pathname === "/login" && request.method === "POST") {
      if (!this.allowPassword) {
        return htmlResponse(
          renderLoginPage({
            ...prefs,
            error: "password_disabled",
            oauthEnabled: this.oauthEnabled,
            idpName: this.externalIdp?.enabled ? this.externalIdp.displayName : undefined,
            allowPassword: false,
          }),
          403
        );
      }
      const ct = (request.headers.get("content-type") || "").toLowerCase();
      let submitted = "";
      if (ct.includes("application/json")) {
        try {
          submitted = String((await request.json())?.password || "");
        } catch {
          submitted = "";
        }
      } else {
        submitted = new URLSearchParams(await request.text()).get("password") || "";
      }

      if (!this.password) {
        return htmlResponse(
          renderLoginPage({ ...prefs, error: "not_configured", oauthEnabled: this.oauthEnabled }),
          503
        );
      }
      if (!timingSafeEqualStr(submitted, this.password)) {
        return htmlResponse(
          renderLoginPage({ ...prefs, error: "wrong", oauthEnabled: this.oauthEnabled }),
          403
        );
      }

      const raw = randomUrlSafe(32);
      const hash = await sha256Hex(raw);
      this.sql.exec("DELETE FROM ui_sessions WHERE expires_at <= ?", Date.now());
      this.sql.exec(
        "INSERT INTO ui_sessions (token_hash, expires_at) VALUES (?, ?)",
        hash,
        Date.now() + SESSION_TTL_MS
      );
      const secure = url.protocol === "https:" ? "; Secure" : "";
      return new Response(null, {
        status: 302,
        headers: {
          Location: "/",
          "Set-Cookie": `${SESSION_COOKIE}=${encodeURIComponent(raw)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`,
        },
      });
    }

    if (pathname === "/logout" && request.method === "POST") {
      const cookies = parseCookies(request.headers.get("cookie"));
      const raw = cookies[SESSION_COOKIE];
      if (raw) {
        const hash = await sha256Hex(raw);
        this.sql.exec("DELETE FROM ui_sessions WHERE token_hash = ?", hash);
      }
      return new Response(null, {
        status: 302,
        headers: {
          Location: "/login",
          "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
        },
      });
    }

    if (pathname === "/api/fleet" && request.method === "GET") {
      const authed = (await this._isCookieAuthed(request)) || (await this.isBearerAuthorized(request));
      if (!authed) {
        return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
      }
      return jsonResponse(this.getFleetData(url.searchParams.get("node")));
    }

    if (pathname === "/api/nodes" || pathname.startsWith("/api/nodes/")) {
      const adminResp = await this._handleNodeAdmin(request, url);
      if (adminResp) return adminResp;
    }

    if (pathname === "/api/oauth/clients" && request.method === "GET") {
      const denied = await this._authorizeAdminApi(request, url);
      if (denied) return denied;
      if (!this.oauthAdmin || !this.oauthAdmin.isEnabled()) {
        return jsonResponse({ ok: true, enabled: false, clients: [] }, 200, NO_STORE);
      }
      return jsonResponse(
        { ok: true, enabled: true, clients: this.oauthAdmin.listClients() },
        200,
        NO_STORE
      );
    }

    if (pathname === "/api/oauth/clients/cleanup" && request.method === "POST") {
      const denied = await this._authorizeAdminApi(request, url, { mutating: true });
      if (denied) return denied;
      if (!this.oauthAdmin || !this.oauthAdmin.isEnabled()) {
        return jsonResponse({ ok: false, error: "OAuth is not enabled." }, 404, NO_STORE);
      }
      return adminJson(this.oauthAdmin.cleanupUnusedClients());
    }

    const oauthMatch = pathname.match(/^\/api\/oauth\/clients\/([^/]+)$/);
    if (oauthMatch && request.method === "PATCH") {
      const denied = await this._authorizeAdminApi(request, url, { mutating: true });
      if (denied) return denied;
      if (!this.oauthAdmin || !this.oauthAdmin.isEnabled()) {
        return jsonResponse({ ok: false, error: "OAuth is not enabled." }, 404, NO_STORE);
      }
      let clientId;
      try {
        clientId = decodeURIComponent(oauthMatch[1]);
      } catch {
        return jsonResponse({ ok: false, error: "Invalid client ID." }, 400, NO_STORE);
      }
      let raw;
      try {
        raw = await readBodyLimited(request, 4096);
      } catch {
        return jsonResponse({ ok: false, error: "Invalid request body." }, 400, NO_STORE);
      }
      if (raw === null) {
        return jsonResponse({ ok: false, error: "Request body is too large." }, 413, NO_STORE);
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return jsonResponse({ ok: false, error: "Invalid JSON body." }, 400, NO_STORE);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return jsonResponse({ ok: false, error: "Body must be a JSON object." }, 400, NO_STORE);
      }
      return adminJson(this.oauthAdmin.updateClientAlias(clientId, body.alias));
    }

    if (oauthMatch && request.method === "DELETE") {
      const denied = await this._authorizeAdminApi(request, url, { mutating: true });
      if (denied) return denied;
      if (!this.oauthAdmin || !this.oauthAdmin.isEnabled()) {
        return jsonResponse({ ok: false, error: "OAuth is not enabled." }, 404, NO_STORE);
      }
      let clientId;
      try {
        clientId = decodeURIComponent(oauthMatch[1]);
      } catch {
        return jsonResponse({ ok: false, error: "Invalid client ID." }, 400, NO_STORE);
      }
      return adminJson(this.oauthAdmin.revokeClient(clientId));
    }

    if (pathname === "/" && request.method === "GET") {
      const authed = (await this._isCookieAuthed(request)) || (await this.isBearerAuthorized(request));
      if (!authed) {
        return Response.redirect(new URL("/login", url).toString(), 302);
      }
      return htmlResponse(renderDashboardPage({ ...prefs, initial: this.getFleetData() }));
    }

    return null;
  }
}
