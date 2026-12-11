import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { runAgentClient } from "../src/cli/agent.js";
import { NodeRegistry } from "../src/hub/registry.js";
import { createLocalToolExecutor, createMcpServer } from "../src/mcp/server.js";
import { JsReplRuntime } from "../src/runtime/js-repl.js";
import { ShellRuntime } from "../src/runtime/shell.js";

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-hub-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (let fn = cleanups.pop(); fn; fn = cleanups.pop()) {
    await fn();
  }
  for (let dir = tmpDirs.pop(); dir; dir = tmpDirs.pop()) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Multi-node Hub (NodeRegistry)", () => {
  it("loads nodes.json, resolves default_node, and hot-reloads without dropping unaffected nodes", () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, "nodes.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        default_node: "hub-local",
        local_node: { id: "hub-local", description: "Hub", tags: ["hub"] },
        nodes: [
          { id: "mac", type: "agent", token: "tok-mac", description: "Mac" },
          { id: "orc", type: "ssh", target: "ubuntu@127.0.0.1", port: 2222 },
        ],
      }),
    );

    const registry = new NodeRegistry({ configPath: cfgPath, probeIntervalMs: 0 });
    expect(registry.enabled).toBe(true);
    expect(registry.defaultNodeId).toBe("hub-local");
    expect(registry.resolveNodeId()).toBe("hub-local");
    expect(registry.isLocalNode("hub-local")).toBe(true);
    expect(registry.listNodes().total).toBe(3);

    // Update config: remove orc, add win11
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        default_node: "hub-local",
        local_node: { id: "hub-local", description: "Hub", tags: ["hub"] },
        nodes: [
          { id: "mac", type: "agent", token: "tok-mac", description: "Mac" },
          { id: "win11", type: "agent", token: "tok-win", description: "Win11" },
        ],
      }),
    );

    const reloadRes = registry.reload();
    expect(reloadRes.ok).toBe(true);
    expect(reloadRes.added).toEqual(["win11"]);
    expect(reloadRes.removed).toEqual(["orc"]);
    expect(registry.listNodes().total).toBe(3);
    expect(() => registry.resolveNodeId("orc")).toThrow(/Unknown node/);
  });

  it("connects a reverse-tunnel agent over SSE, dispatches tool calls, and preserves offline info cache", async () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, "nodes.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        local_node: { id: "hub", description: "Hub" },
        nodes: [
          { id: "worker-1", type: "agent", token: "secret-agent-token", description: "Worker" },
        ],
      }),
    );

    const registry = new NodeRegistry({ configPath: cfgPath, probeIntervalMs: 0 });
    const app = new Hono();
    app.route("/", registry.createRoutes());

    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once("listening", () => resolve());
    });
    const { port } = server.address() as AddressInfo;

    const agentShell = new ShellRuntime();
    const agentRepl = new JsReplRuntime();
    const agentCallTool = createLocalToolExecutor({ shellRuntime: agentShell, jsRepl: agentRepl });

    const abortController = new AbortController();
    let readyResolve!: (id: string) => void;
    const readyPromise = new Promise<string>((r) => {
      readyResolve = r;
    });

    const agentLoop = runAgentClient({
      hubUrl: `http://127.0.0.1:${port}`,
      nodeToken: "secret-agent-token",
      nodeId: "worker-1",
      callTool: agentCallTool,
      defaultShell: agentShell.getStats().default_shell,
      signal: abortController.signal,
      onReady: (id) => readyResolve(id),
    });

    cleanups.push(async () => {
      abortController.abort();
      await agentLoop.catch(() => {});
      agentShell.cleanupAll();
      await registry.cleanupAll();
      await new Promise<void>((r) => server.close(() => r()));
    });

    const connectedId = await readyPromise;
    expect(connectedId).toBe("worker-1");

    // Verify online status and metadata
    const onlineNode = registry.listNodes().nodes.find((n) => n.id === "worker-1");
    expect(onlineNode?.online).toBe(true);
    expect(onlineNode?.platform).toBe(process.platform);

    // Dispatch js_eval to the agent
    const evalRes = await registry.dispatch("worker-1", "js_eval", {
      session_id: "hub-worker-1",
      code: "21 * 2",
    });
    expect(evalRes.isError).toBe(false);
    const parsed = JSON.parse((evalRes.content[0] as { text: string }).text);
    expect(parsed.ok).toBe(true);
    expect(parsed.result).toBe("42");

    // Disconnect agent and verify offline info cache keeps platform/hostname
    abortController.abort();
    await agentLoop;
    await new Promise((r) => setTimeout(r, 80));

    const offlineNode = registry.listNodes().nodes.find((n) => n.id === "worker-1");
    expect(offlineNode?.online).toBe(false);
    expect(offlineNode?.platform).toBe(process.platform);
  });

  it("dispatches tool calls to an HTTP upstream node via MCP SDK Client and probes /health", async () => {
    const dir = makeTmpDir();
    const upstreamShell = new ShellRuntime();
    const upstreamRepl = new JsReplRuntime();
    const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();

    const upstreamApp = new Hono();
    upstreamApp.get("/health", (c) => c.json({ ok: true }));
    upstreamApp.all("/mcp", async (c) => {
      if (c.req.header("authorization") !== "Bearer upstream-secret") {
        return c.text("Unauthorized", 401);
      }
      const sid = c.req.header("mcp-session-id");
      if (c.req.method === "POST") {
        const body = await c.req.json();
        if (sid) {
          const existing = sessions.get(sid);
          if (!existing) return c.text("Not Found", 404);
          return existing.handleRequest(c.req.raw, { parsedBody: body });
        }
        if (!isInitializeRequest(body)) return c.text("Bad Request", 400);
        const mcpServer = createMcpServer({ shellRuntime: upstreamShell, jsRepl: upstreamRepl });
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (id) => sessions.set(id, transport),
        });
        await mcpServer.connect(transport);
        return transport.handleRequest(c.req.raw, { parsedBody: body });
      }
      return c.text("Method Not Allowed", 405);
    });

    const upstreamServer = serve({ fetch: upstreamApp.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => {
      if (upstreamServer.listening) resolve();
      else upstreamServer.once("listening", () => resolve());
    });
    const { port } = upstreamServer.address() as AddressInfo;

    const cfgPath = path.join(dir, "nodes.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        local_node: { id: "hub" },
        nodes: [
          {
            id: "remote-http",
            type: "http",
            url: `http://127.0.0.1:${port}/mcp`,
            token: "upstream-secret",
          },
        ],
      }),
    );

    const registry = new NodeRegistry({ configPath: cfgPath, probeIntervalMs: 0 });
    cleanups.push(async () => {
      await registry.cleanupAll();
      for (const t of sessions.values()) await t.close().catch(() => {});
      upstreamShell.cleanupAll();
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    });

    const probe = await registry.probeNode("remote-http");
    expect(probe?.online).toBe(true);

    const res = await registry.dispatch("remote-http", "js_eval", {
      session_id: "hub-http-1",
      code: "'from-http-' + (3 + 4)",
    });
    expect(res.isError).toBe(false);
    const parsed = JSON.parse((res.content[0] as { text: string }).text);
    expect(parsed.ok).toBe(true);
    expect(parsed.result).toBe("'from-http-7'");
  });

  it("initializes createMcpServer cleanly when local_node is false and no remote nodes exist yet", () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, "nodes.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ local_node: false, nodes: [] }));

    const registry = new NodeRegistry({ configPath: cfgPath, probeIntervalMs: 0 });
    expect(registry.enabled).toBe(true);
    expect(registry.localNodeId).toBeNull();
    expect(registry.defaultNodeId).toBeNull();
    expect(registry.listNodes().total).toBe(0);
    expect(() => registry.resolveNodeId()).toThrow(/No target node specified/);

    const shellRuntime = new ShellRuntime();
    cleanups.push(() => shellRuntime.cleanupAll());
    const jsRepl = new JsReplRuntime();
    const mcpServer = createMcpServer({
      shellRuntime,
      jsRepl,
      nodeRegistry: registry,
    });
    expect(mcpServer).toBeTruthy();
  });
});
