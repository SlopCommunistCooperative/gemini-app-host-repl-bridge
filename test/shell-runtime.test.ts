import { describe, expect, it } from "vitest";
import { JsReplRuntime } from "../src/runtime/js-repl.js";
import {
  buildShellArgs,
  isCmdExe,
  isPowerShell,
  PS_UTF8_PREAMBLE,
  ShellRuntime,
  wrapCommandWithPwdCapture,
} from "../src/runtime/shell.js";

describe("cross-platform shell helpers", () => {
  it("detects PowerShell and cmd.exe accurately", () => {
    expect(isPowerShell("pwsh.exe")).toBe(true);
    expect(isPowerShell("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe(
      true,
    );
    expect(isPowerShell("/usr/local/bin/pwsh")).toBe(true);
    expect(isPowerShell("/bin/zsh")).toBe(false);

    expect(isCmdExe("cmd.exe")).toBe(true);
    expect(isCmdExe("cmd")).toBe(true);
    expect(isCmdExe("/bin/bash")).toBe(false);
  });

  it("encodes PowerShell scripts as UTF-16LE base64 with UTF-8 preamble", () => {
    const script = 'Write-Output "你好世界"';
    const args = buildShellArgs("pwsh.exe", script, false);
    expect(args.slice(0, 4)).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
    ]);
    const decoded = Buffer.from(args[4] ?? "", "base64").toString("utf16le");
    expect(decoded).toBe(PS_UTF8_PREAMBLE + script);
    expect(decoded).toContain("$ProgressPreference = 'SilentlyContinue'");
    expect(decoded).toContain("你好世界");
  });

  it("builds cmd.exe and POSIX shell arguments properly", () => {
    expect(buildShellArgs("cmd.exe", "echo hi", true)).toEqual(["/d", "/s", "/c", "echo hi"]);
    expect(buildShellArgs("/bin/zsh", "echo hi", true)).toEqual(["-lc", "echo hi"]);
    expect(buildShellArgs("/bin/zsh", "echo hi", false)).toEqual(["-c", "echo hi"]);
    expect(buildShellArgs("/bin/sh", "echo hi", true)).toEqual(["-c", "echo hi"]);
  });

  it("wraps commands with shell-appropriate pwd capture", () => {
    const psWrapped = wrapCommandWithPwdCapture("powershell.exe", "cd C:\\Temp", "C:\\pwd.tmp");
    expect(psWrapped).toContain("__HOST_REPL_PWD_FILE");
    expect(psWrapped).toContain("Get-Location");

    const cmdWrapped = wrapCommandWithPwdCapture("cmd.exe", "cd C:\\Temp", "C:\\pwd.tmp");
    expect(cmdWrapped).toContain("%__HOST_REPL_PWD_FILE%");

    const posixWrapped = wrapCommandWithPwdCapture("/bin/zsh", "cd /tmp", "/tmp/pwd.tmp");
    expect(posixWrapped).toContain("trap ");
    expect(posixWrapped).toContain("$__HOST_REPL_PWD_FILE");
  });
});

describe("session LRU eviction (cap 32 per node)", () => {
  it("evicts the least-recently-used shell session once active sessions exceed 32", () => {
    const rt = new ShellRuntime();
    for (let i = 0; i < 32; i++) {
      rt.getSession(`s-${i}`);
    }
    expect(rt.getStats().active_sessions).toBe(32);

    // Touch s-0 so s-1 becomes the oldest
    rt.getSession("s-0");
    rt.getSession("s-32");

    expect(rt.getStats().active_sessions).toBe(32);
    expect(rt.resetSession("s-1").existed).toBe(false);
    expect(rt.resetSession("s-0").existed).toBe(true);
    expect(rt.resetSession("s-32").existed).toBe(true);
  });

  it("evicts the least-recently-used JS REPL session once active sessions exceed 32", async () => {
    const repl = new JsReplRuntime();
    for (let i = 0; i < 32; i++) {
      await repl.eval({ session_id: `j-${i}`, code: `var tag = ${i}; tag` });
    }
    expect(repl.getStats().active_sessions).toBe(32);

    // Touch j-0 so j-1 becomes the oldest
    const kept = await repl.eval({ session_id: "j-0", code: "tag" });
    expect(kept.result).toBe("0");

    // Creating j-32 should evict j-1
    await repl.eval({ session_id: "j-32", code: "var tag = 32; tag" });
    expect(repl.getStats().active_sessions).toBe(32);
    expect(repl.reset({ session_id: "j-1" }).existed).toBe(false);
    expect(repl.reset({ session_id: "j-0" }).existed).toBe(true);
    expect(repl.reset({ session_id: "j-32" }).existed).toBe(true);
  });
});

describe("interactive background jobs (PTY & shell_bg_input)", () => {
  it("supports multi-turn PTY interaction via node-pty", async () => {
    const rt = new ShellRuntime();
    try {
      const started = await rt.startBackground({
        command:
          'printf "PROMPT1:"; read -r a; printf "GOT1:%s\nPROMPT2:" "$a"; read -r b; printf "GOT2:%s:%s\n" "$b" "$(tty)"',
        pty: true,
        login: false,
      });
      expect(started.pty).toBe(true);
      expect(started.job_id).toBeTruthy();

      const promptDeadline = Date.now() + 2000;
      while (Date.now() < promptDeadline) {
        const st = rt.getBackgroundStatus({ job_id: started.job_id });
        if ("stdout" in st && st.stdout.includes("PROMPT1:")) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const r1 = await rt.sendBackgroundInput({
        job_id: started.job_id,
        input: "hello",
        wait_ms: 1500,
      });
      expect(r1.pty).toBe(true);
      expect(r1.running).toBe(true);
      expect(r1.stdout).toContain("GOT1:hello");
      expect(r1.stdout).toContain("PROMPT2:");

      const r2 = await rt.sendBackgroundInput({
        job_id: started.job_id,
        input: "world",
        wait_ms: 1500,
      });
      expect(r2.running).toBe(false);
      expect(r2.exit_code).toBe(0);
      expect(r2.stdout).toContain("GOT2:world:/dev/");
    } finally {
      rt.cleanupAll();
    }
  });

  it("supports pipe stdin interaction when pty is false", async () => {
    const rt = new ShellRuntime();
    try {
      const started = await rt.startBackground({
        command: 'read -r line; echo "ECHO:$line"',
        pty: false,
        login: false,
      });
      expect(started.pty).toBe(false);
      const res = await rt.sendBackgroundInput({
        job_id: started.job_id,
        input: "pipe-value",
        wait_ms: 1500,
      });
      expect(res.running).toBe(false);
      expect(res.exit_code).toBe(0);
      expect(res.stdout).toContain("ECHO:pipe-value");
    } finally {
      rt.cleanupAll();
    }
  });

  it("fails cleanly when pty is requested but node-pty is unavailable", async () => {
    const rt = new ShellRuntime({
      loadPty: async () => ({ mod: null, error: "mock missing node-pty" }),
    });
    await expect(
      rt.startBackground({ command: "echo hi", pty: true, login: false }),
    ).rejects.toThrow(/PTY mode unavailable.*mock missing node-pty/);
  });

  it("drains trailing PTY onData chunks arriving right after onExit", async () => {
    let dataCb: ((data: string) => void) | null = null;
    let exitCb: ((e: { exitCode: number; signal?: number }) => void) | null = null;

    const rt = new ShellRuntime({
      loadPty: async () => ({
        error: null,
        mod: {
          spawn: () => ({
            pid: 99999,
            onData: (cb) => {
              dataCb = cb;
            },
            onExit: (cb) => {
              exitCb = cb;
            },
            write: (input) => {
              // Simulate kernel echo followed by onExit racing ahead of trailing PTY output
              dataCb?.(`${input.trim()}\r\n`);
              exitCb?.({ exitCode: 0 });
              setTimeout(() => {
                dataCb?.("OK:654321\r\n");
              }, 15);
            },
            kill: () => {},
          }),
        },
      }),
    });

    const started = await rt.startBackground({
      command: 'printf "CODE:"; read -r code; echo "OK:$code"',
      pty: true,
      login: false,
    });

    let exitStdout = "";
    const exited = new Promise<void>((resolve) => {
      rt.onBackgroundExit(started.job_id, () => {
        const st = rt.getBackgroundStatus({ job_id: started.job_id });
        if ("stdout" in st) exitStdout = st.stdout;
        resolve();
      });
    });

    const res = await rt.sendBackgroundInput({
      job_id: started.job_id,
      input: "654321",
      wait_ms: 1500,
    });
    await exited;

    expect(res.running).toBe(false);
    expect(res.exit_code).toBe(0);
    expect(res.stdout).toContain("OK:654321");
    expect(exitStdout).toContain("OK:654321");
  });
});
