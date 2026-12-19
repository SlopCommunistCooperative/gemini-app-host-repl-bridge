import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(__dirname, "..");

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to get free port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(port: number, timeoutMs = 8000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return (await res.json()) as Record<string, unknown>;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Server health check timed out");
}

interface BridgeClient {
  request: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  notify: (method: string, params?: Record<string, unknown>) => void;
  close: () => void;
}

function createBridgeClient(stateDir: string, port: number): BridgeClient {
  const proc = spawn(process.execPath, [path.join(REPO_DIR, "dist", "cli", "bridge.js")], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      HOST_REPL_DIR: stateDir,
      HOST_REPL_PORT: String(port),
    },
  });

  const pending = new Map<number, { resolve: (msg: Record<string, unknown>) => void }>();
  let nextId = 1;

  const rl = readline.createInterface({ input: proc.stdout });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as Record<string, unknown>;
    const id = msg.id;
    if (typeof id === "number" && pending.has(id)) {
      const entry = pending.get(id);
      pending.delete(id);
      entry?.resolve(msg);
    }
  });

  proc.stderr.on("data", (d) => {
    process.stderr.write(`[bridge-stderr] ${d}`);
  });

  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout for ${method}`));
        }, 15_000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    notify(method, params = {}) {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
    close() {
      proc.stdin.end();
      proc.kill("SIGTERM");
    },
  };
}

describe("host-repl-mcp end-to-end", () => {
  let port: number;
  let stateDir: string;
  let zdotDir: string;
  let serverProc: ChildProcess;
  let client: BridgeClient;
  const customBinDir = "/tmp/host-repl-custom-rc-bin";

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const resp = await client.request("tools/call", { name, arguments: args });
    const result = resp.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    const first = result.content[0];
    if (!first) throw new Error("Empty tool result");
    return {
      isError: Boolean(result.isError),
      data: JSON.parse(first.text) as Record<string, unknown>,
    };
  };

  beforeAll(async () => {
    port = await getFreePort();
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-test-"));
    zdotDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-zdotdir-"));

    fs.writeFileSync(
      path.join(zdotDir, ".zshrc"),
      [
        'echo "noisy-rc-startup-banner"',
        'export TEST_RC_INHERITED_VAR="from-zshrc-ok"',
        `export PATH="${customBinDir}:$PATH"`,
        "",
      ].join("\n"),
      "utf8",
    );

    const token = crypto.randomBytes(24).toString("hex");
    fs.writeFileSync(path.join(stateDir, "token"), `${token}\n`, { mode: 0o600 });

    serverProc = spawn(process.execPath, [path.join(REPO_DIR, "dist", "cli", "server.js")], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ZDOTDIR: zdotDir,
        HOST_REPL_SHELL: "/bin/zsh",
        HOST_REPL_DIR: stateDir,
        HOST_REPL_PORT: String(port),
      },
    });
    serverProc.stderr?.on("data", (d) => process.stderr.write(`[server-stderr] ${d}`));

    const health = await waitForHealth(port);
    expect(health.ok).toBe(true);
    expect(health.transport).toBe("streamable-http");

    client = createBridgeClient(stateDir, port);
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "vitest-e2e", version: "1.0.0" },
    });
    const initResult = init.result as { serverInfo: { name: string } };
    expect(initResult.serverInfo.name).toBe("gemini-host-repl-bridge");
    client.notify("notifications/initialized");
  });

  afterAll(() => {
    client?.close();
    serverProc?.kill("SIGTERM");
    if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
    if (zdotDir) fs.rmSync(zdotDir, { recursive: true, force: true });
  });

  it("rejects unauthorized HTTP requests", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).toBe(401);
  });

  it("exposes all 8 expected MCP tools with explicit session_id requirements", async () => {
    const toolsResp = await client.request("tools/list");
    const tools = (
      toolsResp.result as {
        tools: Array<{
          name: string;
          description?: string;
          inputSchema?: {
            required?: string[];
            properties?: Record<string, { description?: string }>;
          };
        }>;
      }
    ).tools;
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "shell_exec",
        "shell_session_reset",
        "shell_bg_start",
        "shell_bg_status",
        "shell_bg_input",
        "shell_bg_kill",
        "js_eval",
        "js_reset",
        "host_status",
      ]),
    );

    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const requiredTool of ["js_eval", "js_reset", "shell_session_reset"]) {
      expect(byName.get(requiredTool)?.inputSchema?.required).toContain("session_id");
    }
    for (const tool of tools) {
      const sidDesc = tool.inputSchema?.properties?.session_id?.description;
      if (sidDesc) {
        expect(sidDesc.toLowerCase()).not.toContain("default");
      }
    }
  });

  it("rejects js_eval, js_reset, and shell_session_reset when session_id is missing", async () => {
    for (const [name, args] of [
      ["js_eval", { code: "1 + 1" }],
      ["js_reset", {}],
      ["shell_session_reset", {}],
    ] as const) {
      const resp = await client.request("tools/call", { name, arguments: args });
      const hasError =
        Boolean(resp.error) || Boolean((resp.result as { isError?: boolean } | undefined)?.isError);
      expect(hasError).toBe(true);
    }
  });

  it("inherits interactive shell env & PATH into both shell_exec and js_eval", async () => {
    const status = await callTool("host_status");
    expect(status.isError).toBe(false);
    expect(status.data.ok).toBe(true);
    expect(status.data.port).toBe(port);
    const shellEnv = status.data.shell_env as { loaded: boolean; var_count: number };
    expect(shellEnv.loaded).toBe(true);
    expect(shellEnv.var_count).toBeGreaterThan(0);

    const rcShell = await callTool("shell_exec", {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: zsh parameter expansion
      command: 'printf "%s|%s" "$TEST_RC_INHERITED_VAR" "${PATH%%:*}"',
    });
    expect(rcShell.isError).toBe(false);
    expect(rcShell.data.stdout).toBe(`from-zshrc-ok|${customBinDir}`);

    const rcJs = await callTool("js_eval", {
      session_id: "rc-check",
      code: "process.env.TEST_RC_INHERITED_VAR",
    });
    expect(rcJs.isError).toBe(false);
    expect(rcJs.data.result).toBe("'from-zshrc-ok'");
  });

  it("supports stateful shell sessions, non-zero exit codes, and session reset", async () => {
    const tmpSub = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-cwd-"));
    try {
      const sh1 = await callTool("shell_exec", {
        command: `cd "${tmpSub}" && pwd`,
        session_id: "s1",
        login: false,
      });
      expect(sh1.isError).toBe(false);
      expect(fs.realpathSync(String(sh1.data.cwd))).toBe(fs.realpathSync(tmpSub));

      const sh2 = await callTool("shell_exec", {
        command: "pwd",
        session_id: "s1",
        login: false,
      });
      expect(sh2.isError).toBe(false);
      expect(fs.realpathSync(String(sh2.data.stdout).trim())).toBe(fs.realpathSync(tmpSub));

      const shFail = await callTool("shell_exec", {
        command: "echo fail-msg >&2; exit 7",
        login: false,
      });
      expect(shFail.isError).toBe(true);
      expect(shFail.data.exit_code).toBe(7);
      expect(String(shFail.data.stderr)).toMatch(/fail-msg/);

      const shReset = await callTool("shell_session_reset", { session_id: "s1" });
      expect(shReset.data.existed).toBe(true);
    } finally {
      fs.rmSync(tmpSub, { recursive: true, force: true });
    }
  });

  it("manages background shell jobs", async () => {
    const bgStart = await callTool("shell_bg_start", {
      command: "echo bg-started; sleep 30",
      login: false,
    });
    expect(bgStart.isError).toBe(false);
    const jobId = String(bgStart.data.job_id);
    expect(jobId).toBeTruthy();

    await new Promise((r) => setTimeout(r, 250));
    const bgStat = await callTool("shell_bg_status", { job_id: jobId });
    expect(bgStat.data.running).toBe(true);
    expect(String(bgStat.data.stdout)).toMatch(/bg-started/);

    const bgKill = await callTool("shell_bg_kill", { job_id: jobId });
    expect(bgKill.data.was_running).toBe(true);

    // Interactive PTY job with sensitive input redaction
    const ptyStart = await callTool("shell_bg_start", {
      command: 'printf "CODE:"; read -r code; echo "OK:$code"',
      pty: true,
      login: false,
    });
    expect(ptyStart.isError).toBe(false);
    expect(ptyStart.data.pty).toBe(true);
    const ptyJobId = String(ptyStart.data.job_id);
    const promptDeadline = Date.now() + 2000;
    while (Date.now() < promptDeadline) {
      const st = await callTool("shell_bg_status", { job_id: ptyJobId });
      if (String(st.data.stdout).includes("CODE:")) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    const ptyIn = await callTool("shell_bg_input", {
      job_id: String(ptyStart.data.job_id),
      input: "654321",
      sensitive: true,
      wait_ms: 1500,
    });
    expect(ptyIn.isError).toBe(false);
    expect(ptyIn.data.running).toBe(false);
    expect(String(ptyIn.data.stdout)).toContain("OK:654321");
  });

  it("supports persistent JS REPL, top-level await, concurrent cwd isolation, and reset", async () => {
    const js1 = await callTool("js_eval", {
      session_id: "r1",
      code: 'var counter = 10; console.log("init", counter); counter + 5',
    });
    expect(js1.isError).toBe(false);
    expect(js1.data.result).toBe("15");
    expect(js1.data.console).toBe("init 10");

    const js2 = await callTool("js_eval", {
      session_id: "r1",
      code: "counter += 32; counter",
    });
    expect(js2.isError).toBe(false);
    expect(js2.data.result).toBe("42");

    const jsAsync = await callTool("js_eval", {
      session_id: "r1",
      code: 'const os = require("node:os"); await Promise.resolve(os.platform() + ":" + counter)',
    });
    expect(jsAsync.isError).toBe(false);
    expect(String(jsAsync.data.result)).toContain(`${process.platform}:42`);

    const jsReset = await callTool("js_reset", { session_id: "r1" });
    expect(jsReset.data.existed).toBe(true);

    const jsAfterReset = await callTool("js_eval", {
      session_id: "r1",
      code: "typeof counter",
    });
    expect(jsAfterReset.data.result).toBe("'undefined'");

    const cwdDirA = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-cwd-a-"));
    const cwdDirB = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-cwd-b-"));
    fs.writeFileSync(path.join(cwdDirA, "marker.txt"), "from-a", "utf8");
    fs.writeFileSync(path.join(cwdDirB, "marker.txt"), "from-b", "utf8");
    try {
      const [jsCwdA, jsCwdB] = await Promise.all([
        callTool("js_eval", {
          session_id: "cwd-a",
          cwd: cwdDirA,
          code: 'await new Promise((r) => setTimeout(r, 40)); const f = require("node:fs"); f.readFileSync("marker.txt", "utf8") + "|" + process.cwd()',
        }),
        callTool("js_eval", {
          session_id: "cwd-b",
          cwd: cwdDirB,
          code: 'const f = require("node:fs"); f.readFileSync("marker.txt", "utf8") + "|" + process.cwd()',
        }),
      ]);
      expect(jsCwdA.isError).toBe(false);
      expect(jsCwdB.isError).toBe(false);
      expect(String(jsCwdA.data.result)).toContain(`from-a|${fs.realpathSync(cwdDirA)}`);
      expect(String(jsCwdB.data.result)).toContain(`from-b|${fs.realpathSync(cwdDirB)}`);
    } finally {
      fs.rmSync(cwdDirA, { recursive: true, force: true });
      fs.rmSync(cwdDirB, { recursive: true, force: true });
    }
  });

  it("writes audit log entries", () => {
    const auditLog = fs.readFileSync(path.join(stateDir, "audit.jsonl"), "utf8");
    expect(auditLog).toContain('"tool":"shell_exec"');
    expect(auditLog).toContain('"tool":"js_eval"');
  });
});
