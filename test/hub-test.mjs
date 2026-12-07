import { probeSshBanner } from "../src/node-registry.mjs";
import vm from "node:vm";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(__dirname, "..");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Health check timed out on port ${port}`);
}

async function waitUntil(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Condition timed out");
}

async function run() {
  const isWin = process.platform === "win32";
  const hubPort = await getFreePort();
  const httpNodePort = await getFreePort();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-hub-test-"));
  const httpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-httpnode-test-"));

  const hubToken = crypto.randomBytes(20).toString("hex");
  const httpNodeToken = crypto.randomBytes(20).toString("hex");
  const agentToken = crypto.randomBytes(20).toString("hex");

  fs.writeFileSync(path.join(stateDir, "token"), hubToken + "\n", { mode: 0o600 });
  fs.writeFileSync(path.join(httpStateDir, "token"), httpNodeToken + "\n", { mode: 0o600 });

  const nodesConfigPath = path.join(stateDir, "nodes.json");
  fs.writeFileSync(
    nodesConfigPath,
    JSON.stringify(
      {
        default_node: "hub-local",
        local_node: {
          id: "hub-local",
          description: "Hub local machine",
          tags: ["hub"],
        },
        nodes: [
          {
            id: "agent-a",
            type: "agent",
            token: agentToken,
            description: "Reverse-tunnel test agent",
            tags: ["agent"],
          },
          {
            id: "http-b",
            type: "http",
            url: `http://127.0.0.1:${httpNodePort}/mcp`,
            token: httpNodeToken,
            description: "Direct HTTP upstream node",
            tags: ["http"],
          },
          {
            id: "ssh-c",
            type: "ssh",
            target: "user@example.invalid",
            description: "SSH node capability test",
            tags: ["ssh"],
          },
        ],
      },
      null,
      2
    ),
    { mode: 0o600 }
  );

  const httpNodeProc = spawn(process.execPath, [path.join(REPO_DIR, "src", "server.mjs")], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      HOST_REPL_DIR: httpStateDir,
      HOST_REPL_PORT: String(httpNodePort),
      HOST_REPL_INHERIT_SHELL_ENV: "0",
    },
  });

  const hubProc = spawn(process.execPath, [path.join(REPO_DIR, "src", "server.mjs")], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      HOST_REPL_DIR: stateDir,
      HOST_REPL_PORT: String(hubPort),
      HOST_REPL_NODES_CONFIG: nodesConfigPath,
      HOST_REPL_INHERIT_SHELL_ENV: "0",
    },
  });

  let agentProc = null;
  const startAgent = () =>
    spawn(
      process.execPath,
      [path.join(REPO_DIR, "src", "server.mjs"), "--connect", `http://127.0.0.1:${hubPort}`],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          HOST_REPL_NODE_TOKEN: agentToken,
          HOST_REPL_NODE_ID: "agent-a",
          HOST_REPL_INHERIT_SHELL_ENV: "0",
        },
      }
    );

  const hubUrl = `http://127.0.0.1:${hubPort}/mcp`;
  let sessionId = null;

  async function rpc(method, params = {}) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${hubToken}`,
    };
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    const res = await fetch(hubUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
    });
    assert.equal(res.status, 200);
    const sid = res.headers.get("mcp-session-id");
    if (sid) sessionId = sid;
    return res.json();
  }

  async function callTool(name, args = {}) {
    const resp = await rpc("tools/call", { name, arguments: args });
    return {
      isError: Boolean(resp.result.isError),
      data: JSON.parse(resp.result.content[0].text),
    };
  }

  try {
    await waitForHealth(httpNodePort);
    const hubHealth = await waitForHealth(hubPort);
    assert.equal(hubHealth.hub.enabled, true);
    assert.equal(hubHealth.hub.default_node, "hub-local");
    assert.equal(hubHealth.hub.total_nodes, 4);

    // 1. Unauthorized agent stream is rejected
    const badAgent = await fetch(`http://127.0.0.1:${hubPort}/agent/stream`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(badAgent.status, 401);

    // 2. Initialize & verify tools/list includes list_nodes and node parameter
    await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "hub-test", version: "1.0.0" },
    });
    const toolsResp = await rpc("tools/list");
    const tools = toolsResp.result.tools;
    const listNodesTool = tools.find((t) => t.name === "list_nodes");
    assert.ok(listNodesTool, "Missing list_nodes tool");
    const shellTool = tools.find((t) => t.name === "shell_exec");
    assert.ok(shellTool.inputSchema.properties.node, "shell_exec missing node param");

    // 3. Offline agent returns clear error
    const offlineCall = await callTool("host_status", { node: "agent-a" });
    assert.equal(offlineCall.isError, true);
    assert.match(offlineCall.data.error, /offline/i);

    // 4. Connect reverse-tunnel agent & verify list_nodes sees it online
    agentProc = startAgent();
    await waitUntil(async () => {
      const r = await callTool("list_nodes");
      const a = r.data.nodes.find((n) => n.id === "agent-a");
      return a && a.online === true;
    });

    const nodesInfo = await callTool("list_nodes");
    assert.equal(nodesInfo.isError, false);
    const agentMeta = nodesInfo.data.nodes.find((n) => n.id === "agent-a");
    assert.equal(agentMeta.online, true);
    assert.equal(agentMeta.platform, process.platform);

    // 5. Execute shell_exec across local, reverse-tunnel agent, and direct HTTP node
    const cmd = isWin ? "Write-Output 'hello-node'" : "echo hello-node";
    for (const nodeId of ["hub-local", "agent-a", "http-b"]) {
      const res = await callTool("shell_exec", { node: nodeId, command: cmd, login: false });
      assert.equal(res.isError, false, `shell_exec failed on ${nodeId}`);
      assert.match(res.data.stdout, /hello-node/);
    }

    // 6. Verify isolated js_eval state across nodes
    await callTool("js_eval", { node: "hub-local", session_id: "iso", code: "globalThis.who = 'local'; globalThis.who" });
    await callTool("js_eval", { node: "agent-a", session_id: "iso", code: "globalThis.who = 'agent'; globalThis.who" });
    await callTool("js_eval", { node: "http-b", session_id: "iso", code: "globalThis.who = 'http'; globalThis.who" });

    const rLocal = await callTool("js_eval", { node: "hub-local", session_id: "iso", code: "globalThis.who" });
    const rAgent = await callTool("js_eval", { node: "agent-a", session_id: "iso", code: "globalThis.who" });
    const rHttp = await callTool("js_eval", { node: "http-b", session_id: "iso", code: "globalThis.who" });
    assert.equal(rLocal.data.result, "'local'");
    assert.equal(rAgent.data.result, "'agent'");
    assert.equal(rHttp.data.result, "'http'");

    // 7. SSH-only node cleanly rejects unsupported js_eval
    const sshJs = await callTool("js_eval", { node: "ssh-c", code: "1+1" });
    assert.equal(sshJs.isError, true);
    assert.match(sshJs.data.error, /not supported on SSH-only node/);

    // 8. Disconnect agent -> offline -> reconnect -> online again
    agentProc.kill("SIGTERM");
    await waitUntil(async () => {
      const r = await callTool("list_nodes");
      return r.data.nodes.find((n) => n.id === "agent-a")?.online === false;
    });

    agentProc = startAgent();
    await waitUntil(async () => {
      const r = await callTool("list_nodes");
      return r.data.nodes.find((n) => n.id === "agent-a")?.online === true;
    });

    const afterReconnect = await callTool("host_status", { node: "agent-a" });
    assert.equal(afterReconnect.isError, false);
    assert.equal(afterReconnect.data.ok, true);

    // 9. Fleet Dashboard UI enabled in Hub mode (static token fallback) & disabled on plain loopback httpNode
    const plainUiRes = await fetch(`http://127.0.0.1:${httpNodePort}/login`);
    assert.equal(plainUiRes.status, 404);

    const hubLoginRes = await fetch(`http://127.0.0.1:${hubPort}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      redirect: "manual",
      body: new URLSearchParams({ password: hubToken }),
    });
    assert.equal(hubLoginRes.status, 302);
    const hubCookie = (hubLoginRes.headers.get("set-cookie") || "").split(";")[0];
    assert.match(hubCookie, /host_repl_ui_session=/);

    const hubDashRes = await fetch(`http://127.0.0.1:${hubPort}/`, {
      headers: { Cookie: hubCookie },
    });
    assert.equal(hubDashRes.status, 200);
    const hubDashHtml = await hubDashRes.text();
    const scriptMatch = hubDashHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, "Dashboard HTML should contain an inline <script> block");
    new vm.Script(scriptMatch[1], { filename: "dashboard-inline.js" });

    const fleetApiRes = await fetch(`http://127.0.0.1:${hubPort}/api/fleet`, {
      headers: { Cookie: hubCookie },
    });
    assert.equal(fleetApiRes.status, 200);
    const fleetData = await fleetApiRes.json();
    assert.equal(fleetData.ok, true);
    assert.equal(fleetData.hub.enabled, true);
    assert.equal(fleetData.nodes.length, 4);
    const localNode = fleetData.nodes.find((n) => n.type === "local");
    assert.ok(localNode?.default_shell, "local node should include default_shell");
    assert.ok(fleetData.audit.length >= 1);

    console.log("10. Verify SSH banner probe distinguishes real SSH from immediate-close (e.g. dead frp backend)...");
    const liveSsh = net.createServer((sock) => {
      sock.write("SSH-2.0-OpenSSH_9.6\r\n");
      sock.end();
    });
    const deadFrp = net.createServer((sock) => {
      sock.end();
    });
    await new Promise((r) => liveSsh.listen(0, "127.0.0.1", r));
    await new Promise((r) => deadFrp.listen(0, "127.0.0.1", r));
    try {
      const okRes = await probeSshBanner("user@127.0.0.1", liveSsh.address().port, 2000);
      assert.equal(okRes.online, true);
      const failRes = await probeSshBanner("user@127.0.0.1", deadFrp.address().port, 2000);
      assert.equal(failRes.online, false);
      assert.equal(failRes.error, "Closed before SSH banner");
    } finally {
      liveSsh.close();
      deadFrp.close();
    }

    console.log("ALL MULTI-NODE HUB TESTS PASSED!");
  } finally {
    if (agentProc) agentProc.kill("SIGTERM");
    hubProc.kill("SIGTERM");
    httpNodeProc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(httpStateDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
