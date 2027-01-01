import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { afterAll, describe, expect, it } from "vitest";
import { InboundOAuthServer } from "../src/auth/oauth-server.js";
import { AuditLogger } from "../src/infra/audit.js";
import { createMcpServer } from "../src/mcp/server.js";
import { JsReplRuntime } from "../src/runtime/js-repl.js";
import { ShellRuntime } from "../src/runtime/shell.js";
import { AuditFeed } from "../src/ui/audit-feed.js";
import { FleetDashboardUI, redactString, sanitizeValue } from "../src/ui/dashboard.js";

describe("FleetDashboardUI", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-ui-test-"));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("redacts tokens and sensitive keys from audit entries", () => {
    expect(redactString("Authorization: Bearer abcdef1234567890")).toContain("Bearer [REDACTED]");
    expect(redactString("api_key=sk-1234567890abcdef1234")).toContain("[REDACTED]");
    const sanitized = sanitizeValue({
      command: "echo ok",
      password: "secret",
      nested: { token: "xyz", safe: 42 },
    }) as Record<string, unknown>;
    expect(sanitized.password).toBe("[REDACTED]");
    expect((sanitized.nested as Record<string, unknown>).token).toBe("[REDACTED]");
    expect((sanitized.nested as Record<string, unknown>).safe).toBe(42);
  });

  it("handles login, cookie sessions, bearer auth on /api/fleet, and logout", async () => {
    const oauthProvider = new InboundOAuthServer({
      enabled: true,
      stateDir: tmpDir,
      password: "dashboard-secret-pw",
    });
    const auditLogger = new AuditLogger(tmpDir, true);
    auditLogger.write({ tool: "shell_exec", args: { password: "leak", command: "ls" }, ok: true });

    const ui = new FleetDashboardUI({
      oauthProvider,
      auditLogger,
      staticToken: "static-tok",
      isAuthorized: (auth) => auth === "Bearer static-tok",
      getStats: () => ({ activeSessions: 2 }),
    });
    expect(ui.enabled).toBe(true);
    const app = ui.createRoutes();

    // Unauthenticated / redirects to /login
    const rootRes = await app.request("/");
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get("location")).toBe("/login");

    // GET /login renders login page
    const loginPage = await app.request("/login");
    expect(loginPage.status).toBe(200);
    expect(await loginPage.text()).toContain("Host REPL");

    // ... in the theme and the language its reader chose
    const choices = { cookie: "host_repl_theme=dark; host_repl_lang=zh" };
    const chosenPage = await app.request("/login", { headers: choices });
    expect(await chosenPage.text()).toContain('<html lang="zh-Hans" data-theme="dark">');

    // Wrong password returns 403
    const badLogin = await app.request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "wrong" }),
    });
    expect(badLogin.status).toBe(403);

    // Correct password sets HttpOnly cookie & redirects to /
    const goodLogin = await app.request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "dashboard-secret-pw" }),
    });
    expect(goodLogin.status).toBe(302);
    const setCookie = goodLogin.headers.get("set-cookie") || "";
    expect(setCookie).toContain("host_repl_ui_session=");
    const cookiePair = setCookie.split(";")[0] || "";

    // Authenticated GET / returns dashboard HTML
    const authedDash = await app.request("/", { headers: { Cookie: cookiePair } });
    expect(authedDash.status).toBe(200);
    expect(await authedDash.text()).toContain("/api/fleet");

    // Authenticated GET /api/fleet via cookie returns redacted audit & hub stats
    const fleetRes = await app.request("/api/fleet", { headers: { Cookie: cookiePair } });
    expect(fleetRes.status).toBe(200);
    const fleet = (await fleetRes.json()) as {
      ok: boolean;
      hub: {
        active_sessions: number;
        features?: {
          dynamic_nodes: boolean;
          enroll_enabled: boolean;
          enroll_auto_approve: boolean;
        };
      };
      audit: Array<{ args?: { password?: string } }>;
    };
    expect(fleet.ok).toBe(true);
    expect(fleet.hub.active_sessions).toBe(2);
    expect(fleet.hub.features).toEqual({
      dynamic_nodes: false,
      enroll_enabled: false,
      enroll_auto_approve: false,
    });
    const shellAudit = fleet.audit.find((a) => a.args?.password !== undefined);
    expect(shellAudit?.args?.password).toBe("[REDACTED]");

    // Bearer auth also works on /api/fleet
    const bearerRes = await app.request("/api/fleet", {
      headers: { Authorization: "Bearer static-tok" },
    });
    expect(bearerRes.status).toBe(200);

    // Unauthenticated /api/fleet returns 401
    const unauthFleet = await app.request("/api/fleet");
    expect(unauthFleet.status).toBe(401);

    // Logout clears session
    const logoutRes = await app.request("/logout", {
      method: "POST",
      headers: { Cookie: cookiePair },
    });
    expect(logoutRes.status).toBe(302);

    const afterLogout = await app.request("/api/fleet", { headers: { Cookie: cookiePair } });
    expect(afterLogout.status).toBe(401);
  });

  it("supports PATCH alias and POST cleanup on /api/oauth/clients and attributes MCP tool calls", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-ui-oauth-"));
    try {
      const oauthProvider = new InboundOAuthServer({
        enabled: true,
        stateDir: dir,
        password: "pw",
        staticClient: {
          clientId: "static-1",
          clientName: "Static App",
          redirectUris: ["https://static.example/cb"],
        },
      });
      const oauthApp = oauthProvider.createRoutes();
      const reg = (await (
        await oauthApp.request("https://mcp.example/oauth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_name: "Temp App",
            redirect_uris: ["https://temp.example/cb"],
          }),
        })
      ).json()) as { client_id: string };

      const auditLogger = new AuditLogger(dir, true);
      const ui = new FleetDashboardUI({
        oauthProvider,
        auditLogger,
        isAuthorized: (auth) => auth === "Bearer admin-tok",
      });
      const app = ui.createRoutes();
      const headers = { Authorization: "Bearer admin-tok" };

      const patchBad = await app.request(`/api/oauth/clients/${reg.client_id}`, {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: "not-json",
      });
      expect(patchBad.status).toBe(400);

      const patchOk = await app.request(`/api/oauth/clients/${reg.client_id}`, {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ alias: "Dev Mac" }),
      });
      expect(patchOk.status).toBe(200);
      expect(await patchOk.json()).toEqual({
        ok: true,
        client_id: reg.client_id,
        client_name: "Temp App",
        alias: "Dev Mac",
      });

      const cleanupRes = await app.request("/api/oauth/clients/cleanup", {
        method: "POST",
        headers,
      });
      expect(cleanupRes.status).toBe(200);
      expect(await cleanupRes.json()).toEqual({
        ok: true,
        removed_count: 1,
        removed_client_ids: [reg.client_id],
      });

      // Verify Node.js MCP server propagates authInfo.extra.caller into audit.jsonl.
      const shellRuntime = new ShellRuntime();
      const jsRepl = new JsReplRuntime();
      try {
        const mcpServer = createMcpServer({ shellRuntime, jsRepl, auditLogger });
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        await mcpServer.connect(transport);
        const callRes = await transport.handleRequest(
          new Request("https://mcp.example/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
            },
          }),
          {
            parsedBody: {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "host_status", arguments: {} },
            },
            authInfo: {
              token: "",
              clientId: "mcp_demo",
              scopes: [],
              extra: {
                caller: {
                  auth_type: "oauth",
                  client_id: "mcp_demo",
                  client_name: "Demo Client",
                  alias: "Studio",
                },
              },
            },
          },
        );
        expect(callRes.status).toBe(200);
        const lines = fs
          .readFileSync(path.join(dir, "audit.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        expect(lines.at(-1)).toMatchObject({
          tool: "host_status",
          auth_type: "oauth",
          client_id: "mcp_demo",
          client_name: "Demo Client",
          client_alias: "Studio",
        });
      } finally {
        shellRuntime.cleanupAll();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("records of one machine", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-feed-test-"));
  const log = path.join(tmpDir, "audit.jsonl");
  afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
  const line = (n: number, node?: string) =>
    `${JSON.stringify({ ts: at(n), tool: "shell_exec", node, args: { command: `run ${n}` } })}\n`;
  const runs = (feed: AuditFeed, machine?: string[]) => {
    feed.catchUp();
    return feed
      .list(machine)
      .map((e) => Number(/\d+/.exec(JSON.stringify(e).split("run ")[1] || "")));
  };

  it("stay within reach when another machine is busy", () => {
    fs.writeFileSync(log, line(1, "quiet") + line(2));
    const feed = new AuditFeed(log, (v) => v, 3);
    expect(runs(feed)).toEqual([2, 1]);

    for (let n = 3; n < 20; n++) fs.appendFileSync(log, line(n, "busy"));
    expect(runs(feed)).toEqual([19, 18, 17]);
    expect(runs(feed, ["quiet"])).toEqual([19, 18, 17, 1]);
    expect(runs(feed, ["busy"])).toEqual([19, 18, 17]);
    expect(runs(feed, ["local", ""])).toEqual([19, 18, 17, 2]);
    expect(feed.lastUsed(["quiet"])).toBe(at(1));
    expect(feed.lastUsed(["local", ""])).toBe(at(2));
    expect(feed.lastUsed(["never"])).toBeNull();
  });

  it("are read once each, a line at a time, and again when the log is replaced", () => {
    fs.writeFileSync(log, line(1));
    const feed = new AuditFeed(log, (v) => v, 10);
    const half = line(2);
    fs.appendFileSync(log, half.slice(0, 20));
    expect(runs(feed)).toEqual([1]);
    fs.appendFileSync(log, half.slice(20));
    expect(runs(feed)).toEqual([2, 1]);
    expect(runs(feed)).toEqual([2, 1]);

    fs.writeFileSync(log, line(7));
    expect(runs(feed)).toEqual([7]);
    fs.rmSync(log);
    expect(runs(feed)).toEqual([]);
  });

  it("come from the end of a large log", () => {
    const filler = `${JSON.stringify({ ts: at(0), event: "x".repeat(1000) })}\n`;
    fs.writeFileSync(log, line(1, "old") + filler.repeat(2200) + line(2, "new"));
    const feed = new AuditFeed(log, (v) => v, 2);
    feed.catchUp();
    expect(feed.lastUsed(["new"])).toBe(at(2));
    expect(feed.lastUsed(["old"])).toBeNull();
  });

  it("are what /api/fleet?node= adds", async () => {
    fs.writeFileSync(log, line(1));
    for (let n = 2; n < 60; n++) fs.appendFileSync(log, line(n, "elsewhere"));
    const ui = new FleetDashboardUI({
      auditLogger: new AuditLogger(tmpDir, true),
      isAuthorized: () => true,
    });
    const ask = async (query: string) => {
      const res = await ui.createRoutes().request(`/api/fleet${query}`);
      return (await res.json()) as { nodes: { last_used_at: string }[]; audit: { ts: string }[] };
    };
    const all = await ask("");
    expect(all.audit).toHaveLength(50);
    expect(all.nodes[0]?.last_used_at).toBe(at(1));
    const one = await ask("?node=local");
    expect(one.audit).toHaveLength(51);
    expect(one.audit.at(-1)?.ts).toBe(at(1));
    expect((await ask("?node=nobody")).audit).toHaveLength(50);
  });
});

describe("redactString full-length preservation", () => {
  it("does not truncate long command or code strings while still redacting secrets", () => {
    const longCmd = `echo ${"a".repeat(5000)} token=supersecret123`;
    const out = redactString(longCmd);
    expect(out.length).toBeGreaterThan(5000);
    expect(out).not.toContain("truncated");
    expect(out).toContain("token=[REDACTED]");
  });
});
