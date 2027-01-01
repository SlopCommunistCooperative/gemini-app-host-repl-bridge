import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InboundOAuthServer, matchRedirectUri } from "../src/auth/oauth-server.js";

function sha256Base64Url(input: string): string {
  return crypto
    .createHash("sha256")
    .update(input, "utf8")
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

describe("InboundOAuthServer (OAuth 2.1)", () => {
  let stateDir: string;
  let oauth: InboundOAuthServer;
  let app: ReturnType<InboundOAuthServer["createRoutes"]>;
  const password = "test-secret-password";

  beforeAll(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-oauth-srv-"));
    oauth = new InboundOAuthServer({
      enabled: true,
      stateDir,
      publicUrl: "https://mcp.example.com",
      password,
    });
    app = oauth.createRoutes();
  });

  afterAll(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("matches exact, wildcard, and Google dynamic redirect URIs", () => {
    expect(matchRedirectUri(["https://app.example.com/cb"], "https://app.example.com/cb")).toBe(
      true,
    );
    expect(matchRedirectUri(["https://app.example.com/cb"], "https://evil.example.com/cb")).toBe(
      false,
    );
    expect(
      matchRedirectUri(
        ["https://gemini.google.com/oauth/callback"],
        "https://abc.googleusercontent.com/oauth/callback",
      ),
    ).toBe(true);
  });

  it("serves RFC 9728 and RFC 8414 discovery metadata", async () => {
    const pr = await app.request("https://mcp.example.com/.well-known/oauth-protected-resource");
    expect(pr.status).toBe(200);
    const prJson = (await pr.json()) as { resource: string; authorization_servers: string[] };
    expect(prJson.resource).toBe("https://mcp.example.com/mcp");
    expect(prJson.authorization_servers).toEqual(["https://mcp.example.com"]);

    const asMeta = await app.request(
      "https://mcp.example.com/.well-known/oauth-authorization-server",
    );
    expect(asMeta.status).toBe(200);
    const asJson = (await asMeta.json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
    };
    expect(asJson.authorization_endpoint).toBe("https://mcp.example.com/oauth/authorize");
    expect(asJson.token_endpoint).toBe("https://mcp.example.com/oauth/token");
    expect(asJson.registration_endpoint).toBe("https://mcp.example.com/oauth/register");
  });

  it("runs full DCR -> PKCE authorize -> token -> verify -> refresh -> revoke flow", async () => {
    // 1. Dynamic Client Registration
    const regRes = await app.request("https://mcp.example.com/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Test MCP Client",
        redirect_uris: ["https://client.example.com/callback"],
      }),
    });
    expect(regRes.status).toBe(201);
    const reg = (await regRes.json()) as { client_id: string };
    expect(reg.client_id).toMatch(/^mcp_/);

    // 2. GET /oauth/authorize (render consent form with safe CSP without form-action 'self')
    const verifier = "pkce-verifier-random-string-1234567890-abcdef";
    const challenge = sha256Base64Url(verifier);
    const authGet = await app.request(
      `https://mcp.example.com/oauth/authorize?response_type=code&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent("https://client.example.com/callback")}&code_challenge=${challenge}&code_challenge_method=S256&state=st123`,
    );
    expect(authGet.status).toBe(200);
    const csp = authGet.headers.get("content-security-policy") || "";
    expect(csp).not.toContain("form-action");
    const html = await authGet.text();
    const csrfMatch = /name="csrf" value="([^"]+)"/.exec(html);
    expect(csrfMatch?.[1]).toBeTruthy();
    const csrf = csrfMatch?.[1] ?? "";

    // 3. POST /oauth/authorize with wrong password -> 401
    const badPost = await app.request("https://mcp.example.com/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, decision: "approve", password: "wrong" }),
    });
    expect(badPost.status).toBe(401);

    // 4. POST /oauth/authorize with right password -> 302 with code & state
    const okPost = await app.request("https://mcp.example.com/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, decision: "approve", password }),
    });
    expect(okPost.status).toBe(302);
    const location = new URL(okPost.headers.get("location") || "");
    expect(location.origin).toBe("https://client.example.com");
    expect(location.searchParams.get("state")).toBe("st123");
    const code = location.searchParams.get("code") || "";
    expect(code).toBeTruthy();

    // 5. Exchange code for access_token & refresh_token
    const tokRes = await app.request("https://mcp.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: reg.client_id,
        redirect_uri: "https://client.example.com/callback",
        code_verifier: verifier,
      }),
    });
    expect(tokRes.status).toBe(200);
    const tok = (await tokRes.json()) as { access_token: string; refresh_token: string };
    expect(oauth.verifyAccessToken(`Bearer ${tok.access_token}`)).toBe(true);

    // 6. Refresh token reuse (safe across concurrent multi-session refreshes)
    const refRes = await app.request("https://mcp.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tok.refresh_token,
        client_id: reg.client_id,
      }),
    });
    expect(refRes.status).toBe(200);
    const refreshed = (await refRes.json()) as { access_token: string; refresh_token: string };
    expect(refreshed.refresh_token).toBe(tok.refresh_token);
    expect(oauth.verifyAccessToken(`Bearer ${refreshed.access_token}`)).toBe(true);

    // Second refresh with the same refresh_token still succeeds (no invalid_grant race)
    const refRes2 = await app.request("https://mcp.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tok.refresh_token,
        client_id: reg.client_id,
      }),
    });
    expect(refRes2.status).toBe(200);
    const refreshed2 = (await refRes2.json()) as { access_token: string; refresh_token: string };
    expect(refreshed2.refresh_token).toBe(tok.refresh_token);
    expect(oauth.verifyAccessToken(`Bearer ${refreshed2.access_token}`)).toBe(true);

    // 7. Revoke access token
    const revRes = await app.request("https://mcp.example.com/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshed.access_token }),
    });
    expect(revRes.status).toBe(200);
    expect(oauth.verifyAccessToken(`Bearer ${refreshed.access_token}`)).toBe(false);
  });

  it("loads legacy array-formatted oauth-state.json (clients, accessTokens, refreshTokens)", async () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-oauth-legacy-"));
    try {
      const future = Date.now() + 3600_000;
      fs.writeFileSync(
        path.join(legacyDir, "oauth-state.json"),
        JSON.stringify({
          clients: [
            {
              client_id: "mcp_legacy_client",
              client_secret: null,
              client_name: "Legacy Client",
              redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/test"],
              token_endpoint_auth_method: "none",
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              created_at: Date.now(),
            },
          ],
          accessTokens: [
            {
              token: "legacy_access_tok",
              clientId: "mcp_legacy_client",
              scope: "mcp:tools",
              expiresAt: future,
            },
          ],
          refreshTokens: [
            {
              token: "legacy_refresh_tok",
              clientId: "mcp_legacy_client",
              scope: "mcp:tools",
              expiresAt: future,
            },
          ],
        }),
      );

      const oauth = new InboundOAuthServer({
        enabled: true,
        stateDir: legacyDir,
        password: "secret",
        publicUrl: "https://mcp.example.com",
      });
      expect(oauth.verifyAccessToken("Bearer legacy_access_tok")).toBe(true);

      const app = oauth.createRoutes();

      const authRes = await app.request(
        "https://mcp.example.com/oauth/authorize?response_type=code&client_id=mcp_legacy_client&redirect_uri=https://oauth-redirect.googleusercontent.com/r/test&code_challenge=abc123&code_challenge_method=S256",
      );
      expect(authRes.status).toBe(200);
      const html = await authRes.text();
      expect(html).not.toContain("Unknown client_id");
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it("returns caller identity, tracks last_used_at/request_count, updates aliases, and cleans up unused clients", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-oauth-attr-"));
    try {
      const server = new InboundOAuthServer({
        enabled: true,
        stateDir: dir,
        publicUrl: "https://mcp.example.com",
        password: "pw",
        staticClient: {
          clientId: "static-cli",
          clientName: "Static CLI",
          redirectUris: ["https://static.example/cb"],
        },
      });
      const routes = server.createRoutes();

      const regActive = (await (
        await routes.request("https://mcp.example.com/oauth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_name: "Antigravity",
            redirect_uris: ["https://antigravity.google/cb"],
          }),
        })
      ).json()) as { client_id: string };
      const regUnused = (await (
        await routes.request("https://mcp.example.com/oauth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_name: "Antigravity",
            redirect_uris: ["https://antigravity.google/cb2"],
          }),
        })
      ).json()) as { client_id: string };

      const verifier = "pkce-verifier-node-attribution-1234567890";
      const challenge = sha256Base64Url(verifier);
      const authGet = await routes.request(
        `https://mcp.example.com/oauth/authorize?response_type=code&client_id=${regActive.client_id}&redirect_uri=${encodeURIComponent("https://antigravity.google/cb")}&code_challenge=${challenge}&code_challenge_method=S256`,
      );
      const csrf = /name="csrf" value="([^"]+)"/.exec(await authGet.text())?.[1] ?? "";
      const authPost = await routes.request("https://mcp.example.com/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf, decision: "approve", password: "pw" }),
      });
      const code = new URL(authPost.headers.get("location") || "").searchParams.get("code") || "";
      const tok = (await (
        await routes.request("https://mcp.example.com/oauth/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            client_id: regActive.client_id,
            redirect_uri: "https://antigravity.google/cb",
            code_verifier: verifier,
          }),
        })
      ).json()) as { access_token: string };

      expect(server.updateClientAlias("nonexistent", "x")).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(server.updateClientAlias(regActive.client_id, 42)).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(server.updateClientAlias(regActive.client_id, "x".repeat(121))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(server.updateClientAlias(regActive.client_id, "Work Laptop")).toEqual({
        ok: true,
        client_id: regActive.client_id,
        client_name: "Antigravity",
        alias: "Work Laptop",
      });
      expect(server.updateClientAlias("static-cli", "Env Static")).toMatchObject({
        ok: true,
        alias: "Env Static",
      });

      const caller = server.validateAccessToken(`Bearer ${tok.access_token}`);
      expect(caller).toEqual({
        auth_type: "oauth",
        client_id: regActive.client_id,
        client_name: "Antigravity",
        alias: "Work Laptop",
      });
      // Non-recording verify does not increment request_count.
      expect(server.verifyAccessToken(`Bearer ${tok.access_token}`)).toBe(true);

      // Reload from disk preserves alias, request_count, last_used_at (including static client).
      const reloaded = new InboundOAuthServer({
        enabled: true,
        stateDir: dir,
        publicUrl: "https://mcp.example.com",
        password: "pw",
        staticClient: {
          clientId: "static-cli",
          clientName: "Static CLI",
          redirectUris: ["https://static.example/cb"],
        },
      });
      const clients = reloaded.listClients();
      const active = clients.find((c) => c.client_id === regActive.client_id);
      const staticC = clients.find((c) => c.client_id === "static-cli");
      expect(active?.alias).toBe("Work Laptop");
      expect(active?.request_count).toBe(1);
      expect(typeof active?.last_used_at).toBe("number");
      expect(staticC?.alias).toBe("Env Static");
      expect(staticC?.is_static).toBe(true);

      expect(reloaded.cleanupUnusedClients()).toEqual({
        ok: true,
        removed_count: 1,
        removed_client_ids: [regUnused.client_id],
      });
      expect(
        reloaded
          .listClients()
          .map((c) => c.client_id)
          .sort(),
      ).toEqual([regActive.client_id, "static-cli"].sort());
      expect(reloaded.updateClientAlias(regActive.client_id, "")).toMatchObject({
        ok: true,
        alias: null,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
