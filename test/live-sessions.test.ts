import { describe, expect, it } from "vitest";
import { NodeRegistry } from "../src/hub/registry.js";
import { JsReplRuntime } from "../src/runtime/js-repl.js";
import { normalizeNodeLiveState } from "../src/runtime/live-state.js";
import { ShellRuntime } from "../src/runtime/shell.js";
import { FleetDashboardUI } from "../src/ui/dashboard.js";

describe("live sessions snapshot & dashboard payload", () => {
  it("normalizes live state and redacts secrets", () => {
    const state = normalizeNodeLiveState({
      bg_jobs: [
        {
          job_id: "bg_1",
          command: "curl -H 'Authorization: Bearer secret_token_123456'",
          cwd: "/tmp",
          pid: 123,
          pty: true,
          started_at: 1000,
          tail: "token=mysecretvalue123",
        },
      ],
      js_sessions: [
        {
          session_id: "repl_1",
          cwd: "/tmp",
          eval_count: 2,
          created_at: 500,
          updated_at: 2000,
          last_code: "const api_key = 'sk-abcdef12345678901234';",
          last_output: "ok",
          last_ok: true,
        },
      ],
    });
    expect(state.bg_jobs).toHaveLength(1);
    expect(state.bg_jobs[0]?.command).not.toContain("secret_token_123456");
    expect(state.bg_jobs[0]?.tail).toContain("[REDACTED]");
    expect(state.js_sessions[0]?.last_code).toContain("[REDACTED]");
  });

  it("tracks JS REPL sessions and notifies listeners on eval and reset", async () => {
    const repl = new JsReplRuntime();
    let changes = 0;
    const unsub = repl.onLiveChange(() => {
      changes += 1;
    });

    await repl.eval({ session_id: "demo", code: "40 + 2" });
    const live = repl.getLiveSessions();
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      session_id: "demo",
      eval_count: 1,
      last_code: "40 + 2",
      last_output: "42",
      last_ok: true,
    });
    expect(changes).toBe(1);

    repl.reset({ session_id: "demo" });
    expect(repl.getLiveSessions()).toHaveLength(0);
    expect(changes).toBe(2);
    unsub();
  });

  it("tracks running background shell jobs and removes them after exit", async () => {
    const shell = new ShellRuntime();
    const started = await shell.startBackground({
      command: "echo hello-live && sleep 2",
      pty: false,
    });
    const during = shell.getLiveBgJobs();
    expect(during).toHaveLength(1);
    expect(during[0]?.job_id).toBe(started.job_id);
    expect(during[0]?.pty).toBe(false);

    shell.killBackground({ job_id: started.job_id, signal: "SIGKILL" });
    await new Promise((r) => setTimeout(r, 150));
    expect(shell.getLiveBgJobs()).toHaveLength(0);
    shell.cleanupAll();
  });

  it("exposes local live sessions in /api/fleet", async () => {
    const ui = new FleetDashboardUI({
      isAuthorized: () => true,
      getLocalLiveState: () => ({
        bg_jobs: [
          {
            job_id: "bg_99",
            command: "npm run dev",
            cwd: "/app",
            pid: 999,
            pty: true,
            started_at: 1000,
            tail: "ready on :3000",
          },
        ],
        js_sessions: [
          {
            session_id: "s1",
            cwd: "/app",
            eval_count: 4,
            created_at: 500,
            updated_at: 1500,
            last_code: "1+1",
            last_output: "2",
            last_ok: true,
          },
        ],
      }),
    });
    const res = await ui.createRoutes().request("/api/fleet");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      live: {
        bg_jobs: Array<{ node: string; job_id: string }>;
        js_sessions: Array<{ node: string; session_id: string }>;
      };
    };
    expect(body.live.bg_jobs).toHaveLength(1);
    expect(body.live.bg_jobs[0]).toMatchObject({ node: "local", job_id: "bg_99" });
    expect(body.live.js_sessions).toHaveLength(1);
    expect(body.live.js_sessions[0]).toMatchObject({ node: "local", session_id: "s1" });
  });

  it("accepts POST /agent/state on NodeRegistry and ignores offline nodes in getLiveStates", async () => {
    const registry = new NodeRegistry({ hubMode: true });
    // Unauthenticated request rejected
    const unauth = await registry.createRoutes().request("/agent/state", {
      method: "POST",
      body: JSON.stringify({ bg_jobs: [], js_sessions: [] }),
    });
    expect(unauth.status).toBe(401);
    // Offline node state is filtered out by getLiveStates()
    registry.setNodeLiveState("ghost", {
      bg_jobs: [
        { job_id: "bg_1", command: "sleep 10", cwd: "/", pid: 1, pty: false, started_at: 100 },
      ],
      js_sessions: [],
    });
    expect(registry.getLiveStates()).toEqual({});
  });

  it("adjusts agent timestamps for clock skew when sent_at and receivedAt are provided", () => {
    const state = normalizeNodeLiveState(
      {
        sent_at: 200_000,
        bg_jobs: [
          { job_id: "bg_1", command: "top", cwd: "/", pid: 1, pty: true, started_at: 160_000 },
        ],
        js_sessions: [
          { session_id: "s1", cwd: "/", eval_count: 1, created_at: 150_000, updated_at: 190_000 },
        ],
      },
      100_000,
    );
    expect(state.bg_jobs[0]?.started_at).toBe(60_000);
    expect(state.js_sessions[0]?.created_at).toBe(50_000);
    expect(state.js_sessions[0]?.updated_at).toBe(90_000);
  });
});
