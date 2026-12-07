import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";

const SESSION_COOKIE = "host_repl_ui_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_LOGIN_BODY_BYTES = 64 * 1024;
const AUDIT_TAIL_BYTES = 256 * 1024;
const AUDIT_MAX_ENTRIES = 50;

const SENSITIVE_KEY_RE = /(password|passwd|secret|token|authorization|api[_-]?key|cookie|credential)/i;

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseCookies(req) {
  const raw = req.headers.cookie || "";
  const out = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isSecureRequest(req) {
  if (req.socket?.encrypted) return true;
  const xfProto = req.headers["x-forwarded-proto"];
  const proto = (Array.isArray(xfProto) ? xfProto[0] : xfProto || "").split(",")[0].trim().toLowerCase();
  return proto === "https";
}

async function readBody(req, maxBytes = MAX_LOGIN_BODY_BYTES) {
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

function redactString(str) {
  let s = String(str);
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]");
  s = s.replace(/Basic\s+[A-Za-z0-9+/=]{6,}/gi, "Basic [REDACTED]");
  s = s.replace(
    /((?:password|passwd|token|secret|api_key|apikey|auth_token|node_token|client_secret)\s*[:=]\s*['"]?)[^\s'"&;]+/gi,
    "$1[REDACTED]"
  );
  s = s.replace(/\b(?:at|rt|sec)_[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_TOKEN]");
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED_GH_TOKEN]");
  s = s.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]");
  if (s.length > 4000) {
    s = s.slice(0, 4000) + "\n… (truncated)";
  }
  return s;
}

function sanitizeValue(val, depth = 0) {
  if (depth > 6) return "[…]";
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return redactString(val);
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (Array.isArray(val)) {
    return val.slice(0, 50).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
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

function readRecentAuditEntries(logPath, limit = AUDIT_MAX_ENTRIES) {
  if (!logPath) return [];
  try {
    if (!fs.existsSync(logPath)) return [];
    const stat = fs.statSync(logPath);
    if (!stat.size) return [];
    const readSize = Math.min(stat.size, AUDIT_TAIL_BYTES);
    const start = stat.size - readSize;
    const fd = fs.openSync(logPath, "r");
    let raw = "";
    try {
      const buf = Buffer.allocUnsafe(readSize);
      const bytesRead = fs.readSync(fd, buf, 0, readSize, start);
      raw = buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    const lines = raw.split(/\r?\n/);
    if (start > 0 && lines.length > 1) {
      lines.shift();
    }
    const entries = [];
    for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        entries.push(sanitizeValue(parsed));
      } catch {
        // Skip malformed or truncated line
      }
    }
    return entries;
  } catch {
    return [];
  }
}

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    ...extraHeaders,
  });
  res.end(html);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

export class FleetDashboardUI {
  constructor({
    oauthProvider,
    nodeRegistry,
    auditLogger,
    staticToken = null,
    startedAt = Date.now(),
    getStats = null,
    isAuthorized = null,
  }) {
    this.oauthProvider = oauthProvider || null;
    this.nodeRegistry = nodeRegistry || null;
    this.auditLogger = auditLogger || null;
    this.staticToken = staticToken ? String(staticToken).trim() : null;
    this.startedAt = startedAt;
    this.getStats = getStats;
    this.isAuthorized = isAuthorized;
    this.enabled = Boolean(this.oauthProvider?.enabled || this.nodeRegistry?.enabled);
    this.sessions = new Map();
  }

  _getExpectedPassword() {
    if (this.oauthProvider?.enabled && this.oauthProvider.password) {
      return this.oauthProvider.password;
    }
    return this.staticToken || null;
  }

  _pruneSessions() {
    const now = Date.now();
    for (const [k, v] of this.sessions.entries()) {
      if (v.expiresAt <= now) this.sessions.delete(k);
    }
  }

  _isCookieAuthenticated(req) {
    this._pruneSessions();
    const cookies = parseCookies(req);
    const sid = cookies[SESSION_COOKIE];
    if (!sid) return false;
    const sess = this.sessions.get(sid);
    if (!sess || sess.expiresAt <= Date.now()) {
      this.sessions.delete(sid);
      return false;
    }
    return true;
  }

  _buildSessionCookie(req, token, maxAgeSec) {
    const parts = [
      `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
      "HttpOnly",
      "SameSite=Lax",
      "Path=/",
      `Max-Age=${maxAgeSec}`,
    ];
    if (isSecureRequest(req)) {
      parts.push("Secure");
    }
    return parts.join("; ");
  }

  _buildFleetPayload() {
    const stats = this.getStats ? this.getStats() : {};
    let nodes = [];
    let defaultNode = "local";

    if (this.nodeRegistry?.enabled) {
      const listed = this.nodeRegistry.listNodes();
      nodes = listed.nodes || [];
      defaultNode = listed.default_node || "local";
    } else {
      nodes = [
        {
          id: "local",
          type: "local",
          online: true,
          is_default: true,
          description: `Local host (${os.hostname()})`,
          tags: ["local", process.platform],
          platform: process.platform,
          arch: process.arch,
          hostname: os.hostname(),
          node_version: process.version,
          default_shell: stats.shell?.default_shell || process.env.HOST_REPL_SHELL || process.env.SHELL || "",
          capabilities: ["shell_exec", "shell_bg", "js_eval", "host_status"],
        },
      ];
    }

    const onlineCount = nodes.filter((n) => n.online).length;
    const audit = readRecentAuditEntries(this.auditLogger?.logPath, AUDIT_MAX_ENTRIES);

    return {
      ok: true,
      now: Date.now(),
      hub: {
        enabled: Boolean(this.nodeRegistry?.enabled),
        default_node: defaultNode,
        total_nodes: nodes.length,
        online_nodes: onlineCount,
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        node_version: process.version,
        uptime_ms: Date.now() - this.startedAt,
        active_sessions: stats.activeSessions ?? 0,
        active_sse_streams: stats.activeSseStreams ?? 0,
        shell: stats.shell || null,
        js_repl: stats.jsRepl || null,
        oauth: this.oauthProvider ? this.oauthProvider.getStats() : { enabled: false },
      },
      nodes,
      audit,
    };
  }

  async handleRequest(req, res, url) {
    if (!this.enabled) return false;
    const pathname = url.pathname;

    if (pathname === "/login" && req.method === "GET") {
      if (this._isCookieAuthenticated(req)) {
        res.writeHead(302, { Location: "/" });
        res.end();
        return true;
      }
      sendHtml(res, 200, this._renderLoginPage());
      return true;
    }

    if (pathname === "/login" && req.method === "POST") {
      await this._handleLoginPost(req, res);
      return true;
    }

    if (pathname === "/logout" && req.method === "POST") {
      const cookies = parseCookies(req);
      const sid = cookies[SESSION_COOKIE];
      if (sid) this.sessions.delete(sid);
      res.writeHead(302, {
        Location: "/login",
        "Set-Cookie": this._buildSessionCookie(req, "", 0),
      });
      res.end();
      return true;
    }

    if (pathname === "/" && req.method === "GET") {
      if (!this._isCookieAuthenticated(req)) {
        res.writeHead(302, { Location: "/login" });
        res.end();
        return true;
      }
      sendHtml(res, 200, this._renderDashboardPage());
      return true;
    }

    if (pathname === "/api/fleet" && req.method === "GET") {
      const authed = this._isCookieAuthenticated(req) || Boolean(this.isAuthorized && this.isAuthorized(req));
      if (!authed) {
        sendJson(res, 401, { error: "Unauthorized" });
        return true;
      }
      sendJson(res, 200, this._buildFleetPayload());
      return true;
    }

    return false;
  }

  async _handleLoginPost(req, res) {
    const expected = this._getExpectedPassword();
    if (!expected) {
      sendHtml(res, 503, this._renderLoginPage("Authentication password is not configured."));
      return;
    }

    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      sendHtml(res, err.statusCode || 400, this._renderLoginPage("Invalid request body."));
      return;
    }

    let password = "";
    const ct = (req.headers["content-type"] || "").toLowerCase();
    if (ct.includes("application/json")) {
      try {
        password = String(JSON.parse(raw || "{}").password || "");
      } catch {
        password = "";
      }
    } else {
      password = new URLSearchParams(raw).get("password") || "";
    }

    if (!timingSafeEqualStr(password, expected)) {
      this.auditLogger?.write({ event: "ui_login_failed" });
      sendHtml(res, 403, this._renderLoginPage("Invalid password. Please try again."));
      return;
    }

    const token = crypto.randomBytes(32).toString("base64url");
    this.sessions.set(token, { createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS });
    this.auditLogger?.write({ event: "ui_login_succeeded" });

    res.writeHead(302, {
      Location: "/",
      "Set-Cookie": this._buildSessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)),
    });
    res.end();
  }

  _renderLoginPage(errorMsg = "") {
    const authHint = this.oauthProvider?.enabled
      ? "Enter your OAuth approval password to access Fleet Mission Control."
      : "Enter your bridge access token to access Fleet Mission Control.";
    const errorHtml = errorMsg
      ? `<div class="err" role="alert">${escapeHtml(errorMsg)}</div>`
      : "";

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign In · Host REPL Fleet</title>
<style>
  :root {
    --bg-app: #090b10;
    --bg-surface: #11141d;
    --bg-elevated: #171b26;
    --border-subtle: rgba(255,255,255,0.08);
    --border-strong: rgba(255,255,255,0.14);
    --accent: #6366f1;
    --accent-hover: #818cf8;
    --text-primary: #f3f4f6;
    --text-secondary: #9ca3af;
    --text-muted: #6b7280;
    --danger: #ef4444;
  }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    background:
      radial-gradient(circle at 50% -10%, rgba(99,102,241,0.18), transparent 52%),
      var(--bg-app);
    color: var(--text-primary);
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 100vh;
    margin: 0;
    padding: 20px;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    border-radius: 14px;
    padding: 28px;
    max-width: 408px;
    width: 100%;
    box-shadow: 0 24px 64px rgba(0,0,0,0.6), 0 0 0 1px rgba(255,255,255,0.02) inset;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 11px;
    margin-bottom: 22px;
  }
  .logo {
    width: 34px;
    height: 34px;
    border-radius: 9px;
    background: linear-gradient(135deg, rgba(99,102,241,0.3), rgba(99,102,241,0.08));
    border: 1px solid rgba(99,102,241,0.45);
    display: flex;
    align-items: center;
    justify-content: center;
    color: #a5b4fc;
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 14px;
    font-weight: 700;
  }
  .brand-title { font-size: 15px; font-weight: 600; letter-spacing: -0.02em; }
  .brand-sub { font-size: 11.5px; color: var(--text-muted); }
  h1 { margin: 0 0 6px; font-size: 19px; font-weight: 600; letter-spacing: -0.02em; }
  .subtitle { margin: 0 0 20px; font-size: 13px; color: var(--text-secondary); line-height: 1.5; }
  .err {
    background: rgba(239,68,68,0.12);
    border: 1px solid rgba(239,68,68,0.35);
    color: #fca5a5;
    padding: 10px 12px;
    border-radius: 8px;
    font-size: 13px;
    margin-bottom: 14px;
  }
  label {
    display: block;
    font-size: 12px;
    font-weight: 500;
    color: var(--text-secondary);
    margin: 0 0 6px;
  }
  input[type=password] {
    width: 100%;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--border-strong);
    background: var(--bg-app);
    color: var(--text-primary);
    font-size: 14px;
    outline: none;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  input[type=password]:focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px rgba(99,102,241,0.22);
  }
  button {
    width: 100%;
    margin-top: 16px;
    padding: 10px 14px;
    border-radius: 8px;
    border: 1px solid rgba(255,255,255,0.1);
    background: var(--accent);
    color: #fff;
    font-size: 13.5px;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 0.15s ease;
  }
  button:hover { background: var(--accent-hover); }
  .foot {
    margin-top: 16px;
    padding-top: 14px;
    border-top: 1px solid var(--border-subtle);
    font-size: 11.5px;
    color: var(--text-muted);
    display: flex;
    justify-content: space-between;
  }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <div class="logo">&gt;_</div>
      <div>
        <div class="brand-title">Host REPL Fleet</div>
        <div class="brand-sub">Mission Control</div>
      </div>
    </div>
    <h1>Sign in</h1>
    <p class="subtitle">${escapeHtml(authHint)}</p>
    ${errorHtml}
    <form method="POST" action="/login">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" placeholder="Enter password" autocomplete="current-password" required autofocus>
      <button type="submit">Continue to Dashboard</button>
    </form>
    <div class="foot">
      <span>HttpOnly Cookie Session</span>
      <span>24h TTL</span>
    </div>
  </div>
</body>
</html>`;
  }

  _renderDashboardPage() {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mission Control · Host REPL Fleet</title>
<style>
  :root {
    --bg-app: #090b10;
    --bg-surface: #11141d;
    --bg-elevated: #171b26;
    --bg-hover: #1d2230;
    --border-subtle: rgba(255,255,255,0.08);
    --border-strong: rgba(255,255,255,0.15);
    --accent: #6366f1;
    --accent-hover: #818cf8;
    --text-primary: #f3f4f6;
    --text-secondary: #9ca3af;
    --text-muted: #6b7280;
    --success: #10b981;
    --warning: #f59e0b;
    --danger: #ef4444;
    --info: #38bdf8;
    --radius-sm: 6px;
    --radius-md: 10px;
    --radius-lg: 14px;
    --font-sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    --font-mono: "JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg-app);
    color: var(--text-primary);
    font-family: var(--font-sans);
    font-size: 13.5px;
    -webkit-font-smoothing: antialiased;
    min-height: 100vh;
  }
  body {
    background:
      radial-gradient(ellipse 80% 35% at 50% -10%, rgba(99,102,241,0.12), transparent 65%),
      var(--bg-app);
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 30;
    background: rgba(9,11,16,0.82);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    border-bottom: 1px solid var(--border-subtle);
  }
  .topbar-inner {
    max-width: 1520px;
    margin: 0 auto;
    padding: 12px 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 11px;
  }
  .logo {
    width: 30px;
    height: 30px;
    border-radius: 8px;
    background: linear-gradient(135deg, rgba(99,102,241,0.32), rgba(99,102,241,0.08));
    border: 1px solid rgba(99,102,241,0.45);
    display: flex;
    align-items: center;
    justify-content: center;
    color: #a5b4fc;
    font-family: var(--font-mono);
    font-size: 12.5px;
    font-weight: 700;
  }
  .brand-name {
    font-size: 14.5px;
    font-weight: 600;
    letter-spacing: -0.02em;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .mode-pill {
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #a5b4fc;
    background: rgba(99,102,241,0.14);
    border: 1px solid rgba(99,102,241,0.3);
    padding: 2px 7px;
    border-radius: 999px;
  }
  .brand-host {
    font-size: 11.5px;
    color: var(--text-muted);
    font-family: var(--font-mono);
  }
  .top-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 11px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-subtle);
    background: var(--bg-surface);
    color: var(--text-secondary);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.14s ease;
  }
  .btn:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
    border-color: var(--border-strong);
  }
  .btn.active {
    color: #a7f3d0;
    border-color: rgba(16,185,129,0.35);
    background: rgba(16,185,129,0.1);
  }
  .live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--text-muted);
  }
  .btn.active .live-dot {
    background: var(--success);
    box-shadow: 0 0 8px rgba(16,185,129,0.8);
  }
  .container {
    max-width: 1520px;
    margin: 0 auto;
    padding: 20px 24px 36px;
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 12px;
    margin-bottom: 18px;
  }
  .kpi {
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-md);
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .kpi-label {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-muted);
  }
  .kpi-val {
    font-size: 22px;
    font-weight: 600;
    letter-spacing: -0.03em;
    font-family: var(--font-mono);
    color: var(--text-primary);
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .kpi-sub {
    font-size: 11.5px;
    color: var(--text-secondary);
    font-family: var(--font-mono);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 16px;
    padding: 10px 14px;
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-md);
  }
  .search-wrap {
    flex: 1 1 240px;
    max-width: 380px;
  }
  .search-input {
    width: 100%;
    padding: 7px 11px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-subtle);
    background: var(--bg-app);
    color: var(--text-primary);
    font-size: 12.5px;
    outline: none;
  }
  .search-input:focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px rgba(99,102,241,0.2);
  }
  .filter-group {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .pill {
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--border-subtle);
    background: var(--bg-elevated);
    color: var(--text-secondary);
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.12s ease;
  }
  .pill:hover { color: var(--text-primary); border-color: var(--border-strong); }
  .pill.active {
    background: rgba(99,102,241,0.18);
    border-color: rgba(99,102,241,0.5);
    color: #c7d2fe;
  }
  .main-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.75fr) minmax(340px, 1fr);
    gap: 18px;
    align-items: start;
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 12px;
    gap: 10px;
  }
  .section-title {
    font-size: 13px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--text-primary);
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .count-badge {
    font-family: var(--font-mono);
    font-size: 11px;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--bg-elevated);
    border: 1px solid var(--border-subtle);
    color: var(--text-secondary);
  }
  .nodes-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(310px, 1fr));
    gap: 12px;
  }
  .node-card {
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-lg);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    transition: border-color 0.15s ease, transform 0.15s ease;
  }
  .node-card:hover {
    border-color: var(--border-strong);
  }
  .node-card.offline {
    opacity: 0.72;
  }
  .node-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }
  .node-id-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .status-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .status-dot.online {
    background: var(--success);
    box-shadow: 0 0 0 0 rgba(16,185,129,0.7);
    animation: pulse 2.2s infinite;
  }
  .status-dot.offline {
    background: var(--text-muted);
  }
  @keyframes pulse {
    0% { box-shadow: 0 0 0 0 rgba(16,185,129,0.55); }
    70% { box-shadow: 0 0 0 7px rgba(16,185,129,0); }
    100% { box-shadow: 0 0 0 0 rgba(16,185,129,0); }
  }
  .node-id {
    font-size: 15px;
    font-weight: 600;
    font-family: var(--font-mono);
    letter-spacing: -0.02em;
    color: var(--text-primary);
  }
  .default-badge {
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    padding: 2px 6px;
    border-radius: 4px;
    background: rgba(99,102,241,0.16);
    border: 1px solid rgba(99,102,241,0.38);
    color: #c7d2fe;
  }
  .type-badge {
    font-size: 10.5px;
    font-weight: 600;
    font-family: var(--font-mono);
    text-transform: uppercase;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid transparent;
    flex-shrink: 0;
  }
  .type-local { background: rgba(99,102,241,0.14); border-color: rgba(99,102,241,0.34); color: #a5b4fc; }
  .type-agent { background: rgba(16,185,129,0.14); border-color: rgba(16,185,129,0.34); color: #6ee7b7; }
  .type-ssh   { background: rgba(245,158,11,0.14); border-color: rgba(245,158,11,0.34); color: #fcd34d; }
  .type-http  { background: rgba(56,189,248,0.14); border-color: rgba(56,189,248,0.34); color: #7dd3fc; }
  .node-desc {
    margin: -4px 0 0;
    font-size: 12.5px;
    color: var(--text-secondary);
    line-height: 1.45;
  }
  .meta-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px 12px;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--bg-elevated);
    border: 1px solid var(--border-subtle);
  }
  .meta-item {
    min-width: 0;
  }
  .meta-k {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-muted);
    margin-bottom: 2px;
  }
  .meta-v {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .chips-row {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .tag-chip {
    font-size: 11px;
    font-family: var(--font-mono);
    color: var(--text-secondary);
    background: rgba(255,255,255,0.03);
    border: 1px solid var(--border-subtle);
    padding: 2px 7px;
    border-radius: 5px;
    cursor: pointer;
  }
  .tag-chip:hover {
    color: var(--text-primary);
    border-color: var(--border-strong);
  }
  .cap-chip {
    font-size: 10.5px;
    font-family: var(--font-mono);
    color: #93c5fd;
    background: rgba(59,130,246,0.1);
    border: 1px solid rgba(59,130,246,0.22);
    padding: 2px 7px;
    border-radius: 5px;
  }
  .node-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 10px;
    border-top: 1px solid var(--border-subtle);
    margin-top: auto;
  }
  .conn-meta {
    font-size: 11px;
    color: var(--text-muted);
    font-family: var(--font-mono);
  }
  .copy-btn {
    padding: 5px 9px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-subtle);
    background: var(--bg-elevated);
    color: var(--text-secondary);
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.12s ease;
  }
  .copy-btn:hover {
    background: rgba(99,102,241,0.16);
    border-color: rgba(99,102,241,0.45);
    color: #c7d2fe;
  }
  .copy-btn.copied {
    background: rgba(16,185,129,0.16);
    border-color: rgba(16,185,129,0.45);
    color: #6ee7b7;
  }

  /* Audit Panel */
  .audit-panel {
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-lg);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    max-height: calc(100vh - 210px);
    position: sticky;
    top: 72px;
  }
  .audit-header {
    padding: 13px 15px;
    border-bottom: 1px solid var(--border-subtle);
    display: flex;
    flex-direction: column;
    gap: 10px;
    background: rgba(23,27,38,0.55);
  }
  .audit-filters {
    display: flex;
    gap: 8px;
  }
  .select-sm {
    flex: 1;
    min-width: 0;
    padding: 6px 8px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-subtle);
    background: var(--bg-app);
    color: var(--text-primary);
    font-size: 11.5px;
    outline: none;
  }
  .select-sm:focus { border-color: var(--accent); }
  .audit-list {
    overflow-y: auto;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .audit-row {
    background: var(--bg-elevated);
    border: 1px solid var(--border-subtle);
    border-radius: 8px;
    padding: 9px 11px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .audit-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
  }
  .audit-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .audit-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .audit-dot.ok { background: var(--success); }
  .audit-dot.err { background: var(--danger); }
  .audit-dot.evt { background: var(--accent); }
  .audit-tool {
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-weight: 600;
    color: var(--text-primary);
  }
  .audit-node {
    font-family: var(--font-mono);
    font-size: 10.5px;
    padding: 1px 6px;
    border-radius: 4px;
    background: rgba(99,102,241,0.14);
    border: 1px solid rgba(99,102,241,0.28);
    color: #c7d2fe;
  }
  .audit-time {
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--text-muted);
    margin-left: auto;
  }
  .audit-cmd {
    font-family: var(--font-mono);
    font-size: 11.5px;
    line-height: 1.45;
    color: #d1d5db;
    background: var(--bg-app);
    border: 1px solid var(--border-subtle);
    border-radius: 6px;
    padding: 7px 9px;
    white-space: pre-wrap;
    word-break: break-all;
    margin: 0;
  }
  .audit-cmd.collapsed {
    max-height: 54px;
    overflow: hidden;
    position: relative;
  }
  .toggle-cmd {
    align-self: flex-start;
    background: none;
    border: 0;
    padding: 0;
    color: #818cf8;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
  }
  .toggle-cmd:hover { text-decoration: underline; }
  .empty-state {
    padding: 36px 20px;
    text-align: center;
    color: var(--text-muted);
    font-size: 13px;
    background: var(--bg-surface);
    border: 1px dashed var(--border-subtle);
    border-radius: var(--radius-md);
  }
  @media (max-width: 1120px) {
    .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .main-grid { grid-template-columns: 1fr; }
    .audit-panel { position: static; max-height: 540px; }
  }
  @media (max-width: 600px) {
    .container { padding: 14px; }
    .topbar-inner { padding: 10px 14px; }
    .kpi-grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <div class="logo">&gt;_</div>
        <div>
          <div class="brand-name">
            <span>Host REPL Fleet</span>
            <span id="modePill" class="mode-pill">HUB</span>
          </div>
          <div id="hubHost" class="brand-host">Connecting…</div>
        </div>
      </div>
      <div class="top-actions">
        <button id="liveBtn" class="btn active" type="button" title="Toggle 5s auto-refresh">
          <span class="live-dot"></span>
          <span id="liveLabel">Live · 5s</span>
        </button>
        <button id="refreshBtn" class="btn" type="button">Refresh</button>
        <form method="POST" action="/logout" style="margin:0">
          <button class="btn" type="submit">Sign Out</button>
        </form>
      </div>
    </div>
  </header>

  <main class="container">
    <section class="kpi-grid">
      <div class="kpi">
        <span class="kpi-label">Hub Uptime</span>
        <div id="kpiUptime" class="kpi-val">—</div>
        <div id="kpiRuntime" class="kpi-sub">—</div>
      </div>
      <div class="kpi">
        <span class="kpi-label">Fleet Nodes</span>
        <div id="kpiNodes" class="kpi-val">—</div>
        <div id="kpiDefault" class="kpi-sub">—</div>
      </div>
      <div class="kpi">
        <span class="kpi-label">Active MCP Sessions</span>
        <div id="kpiSessions" class="kpi-val">—</div>
        <div id="kpiSse" class="kpi-sub">—</div>
      </div>
      <div class="kpi">
        <span class="kpi-label">OAuth 2.1 Tokens</span>
        <div id="kpiOauth" class="kpi-val">—</div>
        <div id="kpiOauthSub" class="kpi-sub">—</div>
      </div>
    </section>

    <section class="toolbar">
      <div class="search-wrap">
        <input id="searchInput" class="search-input" type="search" placeholder="Filter nodes by ID, hostname, tag, platform…">
      </div>
      <div id="typeFilters" class="filter-group">
        <button class="pill active" data-type="all" type="button">All</button>
        <button class="pill" data-type="local" type="button">local</button>
        <button class="pill" data-type="agent" type="button">agent</button>
        <button class="pill" data-type="ssh" type="button">ssh</button>
        <button class="pill" data-type="http" type="button">http</button>
      </div>
      <div id="tagFilters" class="filter-group"></div>
    </section>

    <section class="main-grid">
      <div>
        <div class="section-head">
          <div class="section-title">
            <span>Fleet Nodes</span>
            <span id="nodesCount" class="count-badge">0</span>
          </div>
          <span id="lastUpdated" class="conn-meta"></span>
        </div>
        <div id="nodesGrid" class="nodes-grid"></div>
      </div>

      <aside class="audit-panel">
        <div class="audit-header">
          <div class="section-head" style="margin-bottom:0">
            <div class="section-title">
              <span>Recent Audit Stream</span>
              <span id="auditCount" class="count-badge">0</span>
            </div>
            <span class="conn-meta">redacted · last 50</span>
          </div>
          <div class="audit-filters">
            <select id="auditNodeFilter" class="select-sm">
              <option value="all">All nodes</option>
            </select>
            <select id="auditToolFilter" class="select-sm">
              <option value="all">All tools / events</option>
            </select>
          </div>
        </div>
        <div id="auditList" class="audit-list"></div>
      </aside>
    </section>
  </main>

<script>
(() => {
  const state = {
    data: null,
    search: "",
    typeFilter: "all",
    tagFilter: null,
    auditNode: "all",
    auditTool: "all",
    autoRefresh: true,
    expandedAudit: new Set(),
    timer: null,
  };

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "—";
    const sec = Math.floor(ms / 1000);
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (d > 0) return d + "d " + h + "h " + m + "m";
    if (h > 0) return h + "h " + m + "m";
    if (m > 0) return m + "m " + s + "s";
    return s + "s";
  }

  function formatRelativeTime(iso) {
    if (!iso) return "";
    const diff = Date.now() - Date.parse(iso);
    if (!Number.isFinite(diff) || diff < 0) return "just now";
    return formatDuration(diff) + " ago";
  }

  function formatClock(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function buildMcpSnippet(node) {
    const sampleCmd = node.platform === "win32" ? "Get-ComputerInfo | Select-Object CsName, OsName" : "uname -a && uptime";
    return JSON.stringify({
      tool: "shell_exec",
      arguments: {
        node: node.id,
        command: sampleCmd
      }
    }, null, 2);
  }

  function renderKpis() {
    const hub = state.data?.hub;
    if (!hub) return;
    document.getElementById("modePill").textContent = hub.enabled ? "HUB" : "OAUTH";
    document.getElementById("hubHost").textContent =
      (hub.hostname || "localhost") + " · " + (hub.platform || "") + "/" + (hub.arch || "");
    document.getElementById("kpiUptime").textContent = formatDuration(hub.uptime_ms);
    document.getElementById("kpiRuntime").textContent = "Node " + (hub.node_version || "—");

    document.getElementById("kpiNodes").innerHTML =
      '<span style="color:var(--success)">' + esc(hub.online_nodes) + '</span>' +
      '<span style="color:var(--text-muted);font-size:15px">/ ' + esc(hub.total_nodes) + '</span>';
    document.getElementById("kpiDefault").textContent = "default: " + (hub.default_node || "local");

    document.getElementById("kpiSessions").textContent = String(hub.active_sessions ?? 0);
    document.getElementById("kpiSse").textContent = (hub.active_sse_streams ?? 0) + " SSE stream(s)";

    if (hub.oauth?.enabled) {
      document.getElementById("kpiOauth").textContent = String(hub.oauth.activeAccessTokens ?? 0);
      document.getElementById("kpiOauthSub").textContent =
        (hub.oauth.activeRefreshTokens ?? 0) + " refresh · " + (hub.oauth.registeredClients ?? 0) + " client(s)";
    } else {
      document.getElementById("kpiOauth").textContent = "Static";
      document.getElementById("kpiOauthSub").textContent = "Bearer token auth";
    }
  }

  function renderTagFilters() {
    const nodes = state.data?.nodes || [];
    const tagCounts = new Map();
    for (const n of nodes) {
      for (const t of (n.tags || [])) {
        tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
      }
    }
    const container = document.getElementById("tagFilters");
    const tags = Array.from(tagCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 10);
    container.innerHTML = tags.map(([tag]) => {
      const active = state.tagFilter === tag ? " active" : "";
      return '<button class="pill' + active + '" data-tag="' + esc(tag) + '" type="button">#' + esc(tag) + '</button>';
    }).join("");
  }

  function renderNodes() {
    const nodes = state.data?.nodes || [];
    const q = state.search.trim().toLowerCase();
    const filtered = nodes.filter((n) => {
      if (state.typeFilter !== "all" && n.type !== state.typeFilter) return false;
      if (state.tagFilter && !(n.tags || []).includes(state.tagFilter)) return false;
      if (!q) return true;
      const hay = [
        n.id, n.type, n.description, n.hostname, n.target, n.url,
        n.platform, n.arch, n.node_version, n.default_shell, ...(n.tags || [])
      ].filter(Boolean).join(" ").toLowerCase();
      return hay.includes(q);
    });

    document.getElementById("nodesCount").textContent = filtered.length + " / " + nodes.length;
    const grid = document.getElementById("nodesGrid");
    if (filtered.length === 0) {
      grid.innerHTML = '<div class="empty-state">No nodes match the current filter.</div>';
      return;
    }

    grid.innerHTML = filtered.map((n) => {
      const hostVal = n.hostname || (n.target ? (n.port && n.port !== 22 ? n.target + ":" + n.port : n.target) : (n.url || "—"));
      const platVal = n.platform ? (n.arch ? n.platform + " / " + n.arch : n.platform) : (n.type === "ssh" ? "ssh" : "—");
      const nodeVer = n.node_version || "—";
      const shellVal = n.default_shell || (n.type === "ssh" ? "login shell" : "—");
      const connText = n.connected_at
        ? "Connected " + formatRelativeTime(n.connected_at)
        : (n.online
          ? (typeof n.latency_ms === "number" ? "Reachable · " + n.latency_ms + "ms" : "Ready")
          : (n.probe_error ? "Offline · " + n.probe_error : "Offline"));
      const tagsHtml = (n.tags || []).map((t) =>
        '<span class="tag-chip" data-tag="' + esc(t) + '">#' + esc(t) + '</span>'
      ).join("");
      const capsHtml = (n.capabilities || []).map((c) =>
        '<span class="cap-chip">' + esc(c) + '</span>'
      ).join("");

      return (
        '<article class="node-card ' + (n.online ? "online" : "offline") + '">' +
          '<div class="node-head">' +
            '<div class="node-id-wrap">' +
              '<span class="status-dot ' + (n.online ? "online" : "offline") + '" title="' + (n.online ? "Online" : "Offline") + '"></span>' +
              '<span class="node-id">' + esc(n.id) + '</span>' +
              (n.is_default ? '<span class="default-badge">Default</span>' : '') +
            '</div>' +
            '<span class="type-badge type-' + esc(n.type) + '">' + esc(n.type) + '</span>' +
          '</div>' +
          (n.description ? '<p class="node-desc">' + esc(n.description) + '</p>' : '') +
          '<div class="meta-grid">' +
            '<div class="meta-item"><div class="meta-k">Host / Endpoint</div><div class="meta-v" title="' + esc(hostVal) + '">' + esc(hostVal) + '</div></div>' +
            '<div class="meta-item"><div class="meta-k">Platform</div><div class="meta-v">' + esc(platVal) + '</div></div>' +
            '<div class="meta-item"><div class="meta-k">Node Runtime</div><div class="meta-v">' + esc(nodeVer) + '</div></div>' +
            '<div class="meta-item"><div class="meta-k">Default Shell</div><div class="meta-v" title="' + esc(shellVal) + '">' + esc(shellVal) + '</div></div>' +
          '</div>' +
          (tagsHtml ? '<div class="chips-row">' + tagsHtml + '</div>' : '') +
          (capsHtml ? '<div class="chips-row">' + capsHtml + '</div>' : '') +
          '<div class="node-foot">' +
            '<span class="conn-meta" title="' + esc(n.connected_at || "") + '">' + esc(connText) + '</span>' +
            '<button class="copy-btn" type="button" data-copy-node="' + esc(n.id) + '">Copy MCP Call</button>' +
          '</div>' +
        '</article>'
      );
    }).join("");
  }

  function populateAuditSelects() {
    const entries = state.data?.audit || [];
    const nodes = new Set();
    const tools = new Set();
    for (const e of entries) {
      if (e.node) nodes.add(e.node);
      const name = e.tool || e.event;
      if (name) tools.add(name);
    }

    const nodeSel = document.getElementById("auditNodeFilter");
    const prevNode = state.auditNode;
    nodeSel.innerHTML = '<option value="all">All nodes</option>' +
      Array.from(nodes).sort().map((n) => '<option value="' + esc(n) + '">' + esc(n) + '</option>').join("");
    if (nodes.has(prevNode)) nodeSel.value = prevNode;
    else state.auditNode = "all";

    const toolSel = document.getElementById("auditToolFilter");
    const prevTool = state.auditTool;
    toolSel.innerHTML = '<option value="all">All tools / events</option>' +
      Array.from(tools).sort().map((t) => '<option value="' + esc(t) + '">' + esc(t) + '</option>').join("");
    if (tools.has(prevTool)) toolSel.value = prevTool;
    else state.auditTool = "all";
  }

  function extractAuditDetail(entry) {
    if (entry.args?.command) return String(entry.args.command);
    if (entry.args?.code) return String(entry.args.code);
    if (entry.args && Object.keys(entry.args).length > 0) return JSON.stringify(entry.args);
    const meta = {};
    for (const [k, v] of Object.entries(entry)) {
      if (["ts", "tool", "event", "node", "ok", "duration_ms"].includes(k)) continue;
      meta[k] = v;
    }
    return Object.keys(meta).length > 0 ? JSON.stringify(meta) : "";
  }

  function renderAudit() {
    const entries = state.data?.audit || [];
    const filtered = entries.filter((e) => {
      if (state.auditNode !== "all" && (e.node || "") !== state.auditNode) return false;
      const name = e.tool || e.event || "";
      if (state.auditTool !== "all" && name !== state.auditTool) return false;
      return true;
    });

    document.getElementById("auditCount").textContent = String(filtered.length);
    const list = document.getElementById("auditList");
    if (filtered.length === 0) {
      list.innerHTML = '<div class="empty-state">No audit records available.</div>';
      return;
    }

    list.innerHTML = filtered.map((e, idx) => {
      const key = (e.ts || "") + "#" + idx;
      const name = e.tool || e.event || "event";
      const dotCls = e.ok === false ? "err" : (e.ok === true ? "ok" : "evt");
      const detail = extractAuditDetail(e);
      const isLong = detail.length > 120 || detail.includes("\\n");
      const expanded = state.expandedAudit.has(key);
      const dur = typeof e.duration_ms === "number" ? e.duration_ms + "ms" : "";

      return (
        '<div class="audit-row">' +
          '<div class="audit-top">' +
            '<div class="audit-badges">' +
              '<span class="audit-dot ' + dotCls + '"></span>' +
              '<span class="audit-tool">' + esc(name) + '</span>' +
              (e.node ? '<span class="audit-node">' + esc(e.node) + '</span>' : '') +
              (dur ? '<span class="conn-meta">' + esc(dur) + '</span>' : '') +
            '</div>' +
            '<span class="audit-time" title="' + esc(e.ts || "") + '">' + esc(formatClock(e.ts)) + '</span>' +
          '</div>' +
          (detail
            ? '<pre class="audit-cmd' + (isLong && !expanded ? " collapsed" : "") + '">' + esc(detail) + '</pre>' +
              (isLong
                ? '<button class="toggle-cmd" type="button" data-audit-key="' + esc(key) + '">' +
                    (expanded ? "Collapse" : "Expand full command") +
                  '</button>'
                : '')
            : '') +
        '</div>'
      );
    }).join("");
  }

  async function loadFleet() {
    try {
      const res = await fetch("/api/fleet", { headers: { Accept: "application/json" } });
      if (res.status === 401) {
        window.location.href = "/login";
        return;
      }
      if (!res.ok) return;
      state.data = await res.json();
      renderKpis();
      renderTagFilters();
      renderNodes();
      populateAuditSelects();
      renderAudit();
      document.getElementById("lastUpdated").textContent = "Updated " + formatClock(new Date().toISOString());
    } catch {
      // Retry on next tick
    }
  }

  function scheduleRefresh() {
    if (state.timer) clearInterval(state.timer);
    if (state.autoRefresh) {
      state.timer = setInterval(loadFleet, 5000);
    }
  }

  document.getElementById("searchInput").addEventListener("input", (e) => {
    state.search = e.target.value;
    renderNodes();
  });

  document.getElementById("typeFilters").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-type]");
    if (!btn) return;
    state.typeFilter = btn.dataset.type;
    for (const b of document.querySelectorAll("#typeFilters .pill")) {
      b.classList.toggle("active", b === btn);
    }
    renderNodes();
  });

  document.addEventListener("click", (e) => {
    const tagBtn = e.target.closest("[data-tag]");
    if (tagBtn) {
      const tag = tagBtn.dataset.tag;
      state.tagFilter = state.tagFilter === tag ? null : tag;
      renderTagFilters();
      renderNodes();
      return;
    }

    const copyBtn = e.target.closest("[data-copy-node]");
    if (copyBtn) {
      const id = copyBtn.dataset.copyNode;
      const node = (state.data?.nodes || []).find((n) => n.id === id);
      if (!node) return;
      const text = buildMcpSnippet(node);
      navigator.clipboard?.writeText(text).then(() => {
        copyBtn.classList.add("copied");
        copyBtn.textContent = "Copied ✓";
        setTimeout(() => {
          copyBtn.classList.remove("copied");
          copyBtn.textContent = "Copy MCP Call";
        }, 1400);
      }).catch(() => {});
      return;
    }

    const toggleBtn = e.target.closest("[data-audit-key]");
    if (toggleBtn) {
      const key = toggleBtn.dataset.auditKey;
      if (state.expandedAudit.has(key)) state.expandedAudit.delete(key);
      else state.expandedAudit.add(key);
      renderAudit();
    }
  });

  document.getElementById("auditNodeFilter").addEventListener("change", (e) => {
    state.auditNode = e.target.value;
    renderAudit();
  });

  document.getElementById("auditToolFilter").addEventListener("change", (e) => {
    state.auditTool = e.target.value;
    renderAudit();
  });

  document.getElementById("refreshBtn").addEventListener("click", loadFleet);

  document.getElementById("liveBtn").addEventListener("click", () => {
    state.autoRefresh = !state.autoRefresh;
    const btn = document.getElementById("liveBtn");
    btn.classList.toggle("active", state.autoRefresh);
    document.getElementById("liveLabel").textContent = state.autoRefresh ? "Live · 5s" : "Paused";
    scheduleRefresh();
  });

  loadFleet();
  scheduleRefresh();
})();
</script>
</body>
</html>`;
  }
}
