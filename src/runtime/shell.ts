import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compactTail, redactInline } from "../infra/audit-summary.js";
import type { LiveBgJob } from "./live-state.js";

const IS_WIN = process.platform === "win32";

function detectDefaultWindowsShell(): string {
  try {
    const res = spawnSync(
      "pwsh.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "exit 0"],
      { stdio: "ignore", windowsHide: true, timeout: 5000 },
    );
    if (!res.error && res.status === 0) {
      return "pwsh.exe";
    }
  } catch {
    // Fall back to Windows PowerShell 5.1
  }
  return "powershell.exe";
}

function detectDefaultPosixShell(): string {
  if (process.env.SHELL) return process.env.SHELL;
  return fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash";
}

const DEFAULT_SHELL =
  process.env.HOST_REPL_SHELL || (IS_WIN ? detectDefaultWindowsShell() : detectDefaultPosixShell());
const DEFAULT_CWD = process.env.HOST_REPL_DEFAULT_CWD || os.homedir();
const DEFAULT_TIMEOUT_MS = Number(process.env.HOST_REPL_DEFAULT_TIMEOUT_MS || 30_000);
const MAX_TIMEOUT_MS = Number(process.env.HOST_REPL_MAX_TIMEOUT_MS || 600_000);
const DEFAULT_MAX_OUTPUT_BYTES = Number(process.env.HOST_REPL_MAX_OUTPUT_BYTES || 65_536);
const BG_BUFFER_MAX_BYTES = Number(process.env.HOST_REPL_BG_BUFFER_BYTES || 262_144);
const MAX_SESSIONS = 32;
const PTY_EXIT_DRAIN_MS = 50;
const PTY_EXIT_MAX_DRAIN_MS = 300;

export interface ShellSession {
  cwd: string;
  env: Record<string, string>;
  updatedAt: number;
}

export interface PtyProcess {
  pid: number;
  write(data: string): void;
  kill(signal?: string): void;
  onData(cb: (data: string) => void): unknown;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): unknown;
}

export interface NodePtyModule {
  spawn(
    file: string,
    args: string[] | string,
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ): PtyProcess;
}

export type PtyLoader = () => Promise<{ mod: NodePtyModule | null; error: string | null }>;

let nodePtyCache: { mod: NodePtyModule | null; error: string | null } | null = null;

async function loadNodePty(): Promise<{ mod: NodePtyModule | null; error: string | null }> {
  if (nodePtyCache) return nodePtyCache;
  let lastError = "node-pty is not installed";
  for (const pkg of ["@lydell/node-pty", "node-pty"]) {
    try {
      const loaded = (await import(pkg)) as NodePtyModule & { default?: NodePtyModule };
      const mod = typeof loaded.spawn === "function" ? loaded : loaded.default;
      if (mod && typeof mod.spawn === "function") {
        nodePtyCache = { mod, error: null };
        return nodePtyCache;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  nodePtyCache = { mod: null, error: lastError };
  return nodePtyCache;
}

export interface BackgroundJob {
  id: string;
  command: string;
  cwd: string;
  pid: number | undefined;
  pty: boolean;
  child: ChildProcess | null;
  ptyProcess: PtyProcess | null;
  running: boolean;
  startedAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  closed: boolean;
  exitListeners: Array<() => void>;
  dataListeners: Array<(stream: "stdout" | "stderr", chunk: Buffer) => void>;
}

export interface ShellExecParams {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeout_ms?: number;
  session_id?: string;
  shell?: string;
  login?: boolean;
  max_output_bytes?: number;
}

export interface ShellExecResult {
  ok: boolean;
  exit_code: number | null;
  signal: NodeJS.Signals | null;
  timed_out: boolean;
  cwd: string;
  session_id: string | null;
  duration_ms: number;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
}

export interface ShellBgStartParams {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  session_id?: string;
  shell?: string;
  login?: boolean;
  pty?: boolean;
}

export interface ShellBgInputParams {
  job_id: string;
  input: string;
  append_newline?: boolean;
  wait_ms?: number;
  sensitive?: boolean;
}

export interface ShellBgStatusParams {
  job_id?: string;
  tail_bytes?: number;
}

export interface ShellBgKillParams {
  job_id: string;
  signal?: "SIGTERM" | "SIGKILL" | "SIGINT" | "SIGHUP";
}

function clamp(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function resolveCwd(requestedCwd?: string, fallbackCwd?: string): string {
  const raw = requestedCwd || fallbackCwd || DEFAULT_CWD;
  const expanded =
    raw.startsWith("~/") || raw.startsWith("~\\")
      ? path.join(os.homedir(), raw.slice(2))
      : raw === "~"
        ? os.homedir()
        : raw;
  const resolved = path.isAbsolute(expanded)
    ? expanded
    : path.resolve(fallbackCwd || DEFAULT_CWD, expanded);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${resolved}`);
  }
  return resolved;
}

export function isPowerShell(shellPath: string): boolean {
  const base = path.win32.basename(shellPath).toLowerCase();
  return (
    base === "powershell" || base === "powershell.exe" || base === "pwsh" || base === "pwsh.exe"
  );
}

export function isCmdExe(shellPath: string): boolean {
  const base = path.win32.basename(shellPath).toLowerCase();
  return base === "cmd" || base === "cmd.exe";
}

export const PS_UTF8_PREAMBLE =
  "$ProgressPreference = 'SilentlyContinue'; " +
  "$__utf8 = [System.Text.UTF8Encoding]::new($false); " +
  "[Console]::InputEncoding = $__utf8; " +
  "[Console]::OutputEncoding = $__utf8; " +
  "$OutputEncoding = $__utf8; " +
  "$PSDefaultParameterValues['*:Encoding'] = 'utf8';\n";

export function buildShellArgs(shellPath: string, script: string, login: boolean): string[] {
  if (isPowerShell(shellPath)) {
    const encoded = Buffer.from(PS_UTF8_PREAMBLE + script, "utf16le").toString("base64");
    return ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
  }
  if (isCmdExe(shellPath)) {
    return ["/d", "/s", "/c", script];
  }
  const base = path.win32.basename(shellPath).toLowerCase();
  if (login && (base === "zsh" || base === "bash")) {
    return ["-lc", script];
  }
  return ["-c", script];
}

export function wrapCommandWithPwdCapture(
  shellPath: string,
  command: string,
  pwdFile: string | null,
): string {
  if (!pwdFile) return command;
  if (isPowerShell(shellPath)) {
    return `try {\n${command}\n} finally { try { [System.IO.File]::WriteAllText($env:__HOST_REPL_PWD_FILE, (Get-Location).Path) } catch {} }`;
  }
  if (isCmdExe(shellPath)) {
    return `${command} & (set "__rc=!ERRORLEVEL!" & cd > "%__HOST_REPL_PWD_FILE%" 2>nul & exit /b !__rc!)`;
  }
  return `trap 'printf "%s" "$PWD" > "$__HOST_REPL_PWD_FILE" 2>/dev/null || true' EXIT\n${command}`;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals = "SIGTERM"): void {
  if (!pid) return;
  if (IS_WIN) {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      return;
    } catch {
      // fallback below
    }
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited
    }
  }
}

function appendLimitedBuffer(
  chunks: Buffer[],
  totalBytes: number,
  chunk: Buffer | string,
  maxBytes: number,
): { totalBytes: number; truncated: boolean } {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (totalBytes >= maxBytes) {
    return { totalBytes, truncated: true };
  }
  const remaining = maxBytes - totalBytes;
  if (buf.length <= remaining) {
    chunks.push(buf);
    return { totalBytes: totalBytes + buf.length, truncated: false };
  }
  chunks.push(buf.subarray(0, remaining));
  return { totalBytes: maxBytes, truncated: true };
}

function appendRollingBuffer(
  existingBuf: Buffer,
  chunk: Buffer | string,
  maxBytes: number,
): { buf: Buffer; truncated: boolean } {
  const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const combined = Buffer.concat([existingBuf, incoming]);
  if (combined.length <= maxBytes) {
    return { buf: combined, truncated: false };
  }
  return {
    buf: combined.subarray(combined.length - maxBytes),
    truncated: true,
  };
}

export class ShellRuntime {
  private readonly isShellEnvLoaded: () => boolean;
  private readonly loadPty: PtyLoader;
  private readonly sessions = new Map<string, ShellSession>();
  private readonly bgJobs = new Map<string, BackgroundJob>();
  private readonly liveChangeListeners = new Set<() => void>();

  constructor({
    isShellEnvLoaded = () => false,
    loadPty = loadNodePty,
  }: { isShellEnvLoaded?: () => boolean; loadPty?: PtyLoader } = {}) {
    this.isShellEnvLoaded = isShellEnvLoaded;
    this.loadPty = loadPty;
  }

  getSession(sessionId: string): ShellSession {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        cwd: DEFAULT_CWD,
        env: {},
        updatedAt: Date.now(),
      };
    } else {
      this.sessions.delete(sessionId);
    }
    this.sessions.set(sessionId, session);
    while (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    return session;
  }

  resetSession(sessionId: string) {
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      throw new Error("Parameter 'session_id' must be a non-empty string.");
    }
    if (sessionId === "*") {
      const count = this.sessions.size;
      this.sessions.clear();
      return { reset: "all", clearedSessions: count };
    }
    const existed = this.sessions.delete(sessionId);
    return { session_id: sessionId, existed, cwd: DEFAULT_CWD };
  }

  async exec({
    command,
    cwd,
    env,
    timeout_ms,
    session_id,
    shell,
    login,
    max_output_bytes,
  }: ShellExecParams): Promise<ShellExecResult> {
    if (typeof command !== "string" || !command.trim()) {
      throw new Error("Parameter 'command' must be a non-empty string.");
    }

    const timeoutMs = clamp(timeout_ms, 500, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
    const maxOutputBytes = clamp(max_output_bytes, 1024, 2 * 1024 * 1024, DEFAULT_MAX_OUTPUT_BYTES);
    const shellPath = shell || DEFAULT_SHELL;
    const useLogin = typeof login === "boolean" ? login : !this.isShellEnvLoaded();

    const session = session_id ? this.getSession(session_id) : null;
    if (session && env && typeof env === "object") {
      Object.assign(session.env, env);
    }

    const effectiveCwd = resolveCwd(cwd, session ? session.cwd : DEFAULT_CWD);
    const pwdFile = session
      ? path.join(
          os.tmpdir(),
          `host-repl-pwd-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
        )
      : null;

    const wrappedScript = wrapCommandWithPwdCapture(shellPath, command, pwdFile);

    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(session ? session.env : {}),
      ...(env && typeof env === "object" ? env : {}),
      ...(pwdFile ? { __HOST_REPL_PWD_FILE: pwdFile } : {}),
    };

    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let killTimer: NodeJS.Timeout | null = null;

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;

      const child = spawn(shellPath, buildShellArgs(shellPath, wrappedScript, useLogin), {
        cwd: effectiveCwd,
        env: mergedEnv,
        detached: !IS_WIN,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => {
          killProcessGroup(child.pid, "SIGKILL");
        }, 2000);
        killTimer.unref();
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        const res = appendLimitedBuffer(stdoutChunks, stdoutBytes, chunk, maxOutputBytes);
        stdoutBytes = res.totalBytes;
        if (res.truncated) stdoutTruncated = true;
      });

      child.stderr.on("data", (chunk: Buffer) => {
        const res = appendLimitedBuffer(stderrChunks, stderrBytes, chunk, maxOutputBytes);
        stderrBytes = res.totalBytes;
        if (res.truncated) stderrTruncated = true;
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (pwdFile) fs.rmSync(pwdFile, { force: true });
        reject(err);
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);

        let finalCwd = effectiveCwd;
        if (pwdFile) {
          try {
            if (fs.existsSync(pwdFile)) {
              const captured = fs.readFileSync(pwdFile, "utf8").trim();
              if (captured && fs.existsSync(captured)) {
                finalCwd = captured;
              }
            }
          } catch {
            // Ignore capture errors
          } finally {
            fs.rmSync(pwdFile, { force: true });
          }
        }

        if (session) {
          session.cwd = finalCwd;
          session.updatedAt = Date.now();
        }

        resolve({
          ok: !timedOut && code === 0,
          exit_code: code,
          signal: signal || null,
          timed_out: timedOut,
          cwd: finalCwd,
          session_id: session_id || null,
          duration_ms: Date.now() - startedAt,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          stdout_truncated: stdoutTruncated,
          stderr_truncated: stderrTruncated,
        });
      });
    });
  }

  async startBackground({
    command,
    cwd,
    env,
    session_id,
    shell,
    login,
    pty = false,
  }: ShellBgStartParams) {
    if (typeof command !== "string" || !command.trim()) {
      throw new Error("Parameter 'command' must be a non-empty string.");
    }

    const shellPath = shell || DEFAULT_SHELL;
    const useLogin = typeof login === "boolean" ? login : !this.isShellEnvLoaded();
    const session = session_id ? this.getSession(session_id) : null;
    const effectiveCwd = resolveCwd(cwd, session ? session.cwd : DEFAULT_CWD);
    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(session ? session.env : {}),
      ...(env && typeof env === "object" ? env : {}),
    };

    const jobId = `bg_${crypto.randomBytes(4).toString("hex")}`;
    const shellArgs = buildShellArgs(shellPath, command, useLogin);

    let child: ChildProcess | null = null;
    let ptyProcess: PtyProcess | null = null;
    let pid: number | undefined;

    if (pty) {
      const { mod, error } = await this.loadPty();
      if (!mod) {
        throw new Error(
          `PTY mode unavailable: node-pty failed to load (${error || "not installed"})`,
        );
      }
      const ptyEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(mergedEnv)) {
        if (typeof v === "string") ptyEnv[k] = v;
      }
      ptyProcess = mod.spawn(shellPath, shellArgs, {
        name: "xterm-256color",
        cols: 120,
        rows: 30,
        cwd: effectiveCwd,
        env: ptyEnv,
      });
      pid = ptyProcess.pid;
    } else {
      child = spawn(shellPath, shellArgs, {
        cwd: effectiveCwd,
        env: mergedEnv,
        detached: !IS_WIN,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      pid = child.pid;
    }

    const job: BackgroundJob = {
      id: jobId,
      command,
      cwd: effectiveCwd,
      pid,
      pty: Boolean(pty),
      child,
      ptyProcess,
      running: true,
      startedAt: Date.now(),
      finishedAt: null,
      exitCode: null,
      signal: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      closed: false,
      exitListeners: [],
      dataListeners: [],
    };

    const emitData = (stream: "stdout" | "stderr", chunk: Buffer) => {
      this.notifyLiveChange();
      for (const cb of [...job.dataListeners]) {
        try {
          cb(stream, chunk);
        } catch {
          // Ignore listener errors
        }
      }
    };

    const notifyExit = () => {
      if (job.closed) return;
      job.closed = true;
      this.notifyLiveChange();
      const listeners = job.exitListeners.splice(0);
      for (const cb of listeners) {
        try {
          cb();
        } catch {
          // Ignore listener errors
        }
      }
    };

    if (ptyProcess) {
      let exitDrainTimer: NodeJS.Timeout | null = null;
      let exitDrainDeadline = 0;

      const schedulePtyExitDrain = () => {
        if (job.closed) return;
        if (exitDrainTimer) clearTimeout(exitDrainTimer);
        const remaining = Math.max(0, exitDrainDeadline - Date.now());
        if (remaining === 0) {
          notifyExit();
          return;
        }
        exitDrainTimer = setTimeout(
          () => {
            exitDrainTimer = null;
            notifyExit();
          },
          Math.min(PTY_EXIT_DRAIN_MS, remaining),
        );
        exitDrainTimer.unref?.();
      };

      ptyProcess.onData((data: string) => {
        const chunk = Buffer.from(data, "utf8");
        const res = appendRollingBuffer(job.stdout, chunk, BG_BUFFER_MAX_BYTES);
        job.stdout = res.buf;
        if (res.truncated) job.stdoutTruncated = true;
        emitData("stdout", chunk);
        if (!job.running && !job.closed) {
          schedulePtyExitDrain();
        }
      });

      ptyProcess.onExit(({ exitCode, signal }) => {
        job.running = false;
        job.exitCode = exitCode;
        job.signal = signal ? (`SIG${signal}` as NodeJS.Signals) : null;
        job.finishedAt = Date.now();
        this.notifyLiveChange();
        exitDrainDeadline = Date.now() + PTY_EXIT_MAX_DRAIN_MS;
        schedulePtyExitDrain();
      });
    } else if (child) {
      child.stdout?.on("data", (chunk: Buffer) => {
        const res = appendRollingBuffer(job.stdout, chunk, BG_BUFFER_MAX_BYTES);
        job.stdout = res.buf;
        if (res.truncated) job.stdoutTruncated = true;
        emitData("stdout", chunk);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const res = appendRollingBuffer(job.stderr, chunk, BG_BUFFER_MAX_BYTES);
        job.stderr = res.buf;
        if (res.truncated) job.stderrTruncated = true;
        emitData("stderr", chunk);
      });

      child.on("exit", (code, signal) => {
        job.running = false;
        job.exitCode = code;
        job.signal = signal || null;
        job.finishedAt = Date.now();
      });

      child.on("close", (code, signal) => {
        job.running = false;
        if (job.exitCode === null) job.exitCode = code;
        if (job.signal === null) job.signal = signal || null;
        if (job.finishedAt === null) job.finishedAt = Date.now();
        notifyExit();
      });

      child.on("error", (err) => {
        job.running = false;
        job.finishedAt = Date.now();
        const res = appendRollingBuffer(
          job.stderr,
          `\n[spawn error] ${err.message}\n`,
          BG_BUFFER_MAX_BYTES,
        );
        job.stderr = res.buf;
        notifyExit();
      });
    }

    this.bgJobs.set(jobId, job);
    this.notifyLiveChange();

    if (this.bgJobs.size > 50) {
      for (const [id, existing] of this.bgJobs) {
        if (!existing.running) {
          this.bgJobs.delete(id);
          if (this.bgJobs.size <= 50) break;
        }
      }
    }

    return {
      job_id: jobId,
      pid: job.pid,
      pty: job.pty,
      cwd: job.cwd,
      command: job.command,
      started_at: new Date(job.startedAt).toISOString(),
    };
  }

  async sendBackgroundInput({
    job_id,
    input,
    append_newline = true,
    wait_ms = 1500,
  }: ShellBgInputParams) {
    if (!job_id) {
      throw new Error("Parameter 'job_id' is required.");
    }
    if (typeof input !== "string") {
      throw new Error("Parameter 'input' must be a string.");
    }
    const job = this.bgJobs.get(job_id);
    if (!job) {
      throw new Error(`Background job not found: ${job_id}`);
    }
    if (!job.running) {
      throw new Error(`Background job is not running: ${job_id} (exit_code=${job.exitCode})`);
    }

    const payload = append_newline ? `${input}${job.pty ? "\r" : "\n"}` : input;
    const waitMs = clamp(wait_ms, 0, 30_000, 1500);
    const startedAt = Date.now();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    return new Promise((resolve, reject) => {
      let settled = false;
      let maxTimer: NodeJS.Timeout | null = null;
      let idleTimer: NodeJS.Timeout | null = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (maxTimer) clearTimeout(maxTimer);
        if (idleTimer) clearTimeout(idleTimer);
        const dIdx = job.dataListeners.indexOf(onData);
        if (dIdx >= 0) job.dataListeners.splice(dIdx, 1);
        const eIdx = job.exitListeners.indexOf(onExit);
        if (eIdx >= 0) job.exitListeners.splice(eIdx, 1);
        resolve({
          job_id: job.id,
          pid: job.pid,
          pty: job.pty,
          running: job.running,
          exit_code: job.exitCode,
          signal: job.signal,
          written_bytes: Buffer.byteLength(payload, "utf8"),
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          duration_ms: Date.now() - startedAt,
        });
      };

      const onData = (stream: "stdout" | "stderr", chunk: Buffer) => {
        if (stream === "stdout") stdoutChunks.push(chunk);
        else stderrChunks.push(chunk);
        if (waitMs > 0) {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(finish, Math.min(250, waitMs));
        }
      };

      const onExit = () => {
        finish();
      };

      job.dataListeners.push(onData);
      job.exitListeners.push(onExit);

      try {
        if (job.ptyProcess) {
          job.ptyProcess.write(payload);
        } else if (job.child?.stdin && !job.child.stdin.destroyed && job.child.stdin.writable) {
          job.child.stdin.write(payload);
        } else {
          throw new Error(`Background job stdin is not writable: ${job_id}`);
        }
      } catch (err) {
        const dIdx = job.dataListeners.indexOf(onData);
        if (dIdx >= 0) job.dataListeners.splice(dIdx, 1);
        const eIdx = job.exitListeners.indexOf(onExit);
        if (eIdx >= 0) job.exitListeners.splice(eIdx, 1);
        reject(err);
        return;
      }

      if (waitMs === 0 || job.closed) {
        finish();
        return;
      }
      maxTimer = setTimeout(finish, waitMs);
    });
  }

  onBackgroundExit(jobId: string, cb: () => void): void {
    const job = this.bgJobs.get(jobId);
    if (!job) {
      throw new Error(`Background job not found: ${jobId}`);
    }
    if (job.closed) {
      queueMicrotask(cb);
      return;
    }
    job.exitListeners.push(cb);
  }

  getBackgroundStatus({ job_id, tail_bytes }: ShellBgStatusParams = {}) {
    const tailBytes = clamp(tail_bytes, 256, BG_BUFFER_MAX_BYTES, 16_384);

    if (!job_id) {
      return {
        jobs: Array.from(this.bgJobs.values()).map((j) => ({
          job_id: j.id,
          pid: j.pid,
          pty: j.pty,
          running: j.running,
          exit_code: j.exitCode,
          signal: j.signal,
          cwd: j.cwd,
          command: j.command,
          duration_ms: (j.finishedAt || Date.now()) - j.startedAt,
        })),
      };
    }

    const job = this.bgJobs.get(job_id);
    if (!job) {
      throw new Error(`Background job not found: ${job_id}`);
    }

    const stdoutSlice =
      job.stdout.length > tailBytes
        ? job.stdout.subarray(job.stdout.length - tailBytes)
        : job.stdout;
    const stderrSlice =
      job.stderr.length > tailBytes
        ? job.stderr.subarray(job.stderr.length - tailBytes)
        : job.stderr;

    return {
      job_id: job.id,
      pid: job.pid,
      pty: job.pty,
      running: job.running,
      exit_code: job.exitCode,
      signal: job.signal,
      cwd: job.cwd,
      command: job.command,
      duration_ms: (job.finishedAt || Date.now()) - job.startedAt,
      stdout: stdoutSlice.toString("utf8"),
      stderr: stderrSlice.toString("utf8"),
      stdout_truncated: job.stdoutTruncated || job.stdout.length > tailBytes,
      stderr_truncated: job.stderrTruncated || job.stderr.length > tailBytes,
    };
  }

  killBackground({ job_id, signal = "SIGTERM" }: ShellBgKillParams) {
    if (!job_id) {
      throw new Error("Parameter 'job_id' is required.");
    }
    const job = this.bgJobs.get(job_id);
    if (!job) {
      throw new Error(`Background job not found: ${job_id}`);
    }
    const allowedSignals = new Set<NodeJS.Signals>(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP"]);
    const sig: NodeJS.Signals = allowedSignals.has(signal) ? signal : "SIGTERM";

    if (job.running) {
      if (job.ptyProcess) {
        try {
          job.ptyProcess.kill(sig);
        } catch {
          // fallback below
        }
      }
      killProcessGroup(job.pid, sig);
    }

    return {
      job_id: job.id,
      pid: job.pid,
      signal_sent: sig,
      was_running: job.running,
    };
  }

  onLiveChange(cb: () => void): () => void {
    this.liveChangeListeners.add(cb);
    return () => {
      this.liveChangeListeners.delete(cb);
    };
  }

  private notifyLiveChange(): void {
    for (const cb of [...this.liveChangeListeners]) {
      try {
        cb();
      } catch {
        // Ignore listener errors
      }
    }
  }

  getLiveBgJobs(): LiveBgJob[] {
    const jobs: LiveBgJob[] = [];
    for (const j of this.bgJobs.values()) {
      if (!j.running) continue;
      const tail = compactTail(j.stdout.toString("utf8")) ?? compactTail(j.stderr.toString("utf8"));
      const cmd = redactInline(j.command).trim();
      jobs.push({
        job_id: j.id,
        command: cmd.length > 300 ? `${cmd.slice(0, 299)}…` : cmd,
        cwd: j.cwd,
        pid: j.pid ?? null,
        pty: j.pty,
        started_at: j.startedAt,
        ...(tail ? { tail } : {}),
      });
    }
    jobs.sort((a, b) => b.started_at - a.started_at);
    return jobs;
  }

  getStats() {
    let runningBg = 0;
    for (const j of this.bgJobs.values()) {
      if (j.running) runningBg++;
    }
    return {
      default_shell: DEFAULT_SHELL,
      default_cwd: DEFAULT_CWD,
      active_sessions: this.sessions.size,
      total_bg_jobs: this.bgJobs.size,
      running_bg_jobs: runningBg,
    };
  }

  cleanupAll(): void {
    for (const job of this.bgJobs.values()) {
      if (job.running) {
        if (job.ptyProcess) {
          try {
            job.ptyProcess.kill("SIGTERM");
          } catch {
            // fallback below
          }
        }
        killProcessGroup(job.pid, "SIGTERM");
      }
    }
  }
}
