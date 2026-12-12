import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import vm from "node:vm";
import { compactTail, redactInline } from "../infra/audit-summary.js";
import { expandHomePath, inferImageMimeType, MAX_IMAGE_BYTES } from "./image.js";
import type { LiveJsSession } from "./live-state.js";

const DEFAULT_CWD = process.env.HOST_REPL_DEFAULT_CWD || os.homedir();
const DEFAULT_TIMEOUT_MS = Number(process.env.HOST_REPL_JS_TIMEOUT_MS || 30_000);
const MAX_TIMEOUT_MS = Number(process.env.HOST_REPL_MAX_TIMEOUT_MS || 600_000);
const DEFAULT_MAX_OUTPUT_BYTES = Number(process.env.HOST_REPL_MAX_OUTPUT_BYTES || 65_536);
const MAX_EMITTED_IMAGES = 16;
const MAX_SESSIONS = 32;

export interface EmittedImage {
  data: string;
  mimeType: string;
}

export type EmitImageInput =
  | string
  | Buffer
  | Uint8Array
  | { path: string; mimeType?: string }
  | { data: string; mimeType: string };

export interface JsReplSession {
  id: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  evalCount: number;
  activeLogs: string[] | null;
  activeImages: EmittedImage[] | null;
  lastCode?: string;
  lastOutput?: string;
  lastOk?: boolean;
  context: vm.Context;
}

export interface JsEvalParams {
  code: string;
  session_id: string;
  cwd?: string;
  timeout_ms?: number;
  max_output_bytes?: number;
}

export interface JsEvalResult {
  ok: boolean;
  session_id: string;
  eval_count: number;
  cwd: string;
  duration_ms: number;
  timed_out: boolean;
  result: string | null;
  result_truncated: boolean;
  console: string;
  console_truncated: boolean;
  error: string | null;
  emitted_images?: number;
  images?: EmittedImage[];
}

function clamp(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function truncateText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  return {
    text: buf.subarray(0, maxBytes).toString("utf8"),
    truncated: true,
  };
}

function formatArgs(args: unknown[]): string {
  return args
    .map((a) =>
      typeof a === "string" ? a : util.inspect(a, { depth: 4, colors: false, maxArrayLength: 100 }),
    )
    .join(" ");
}

function compileScript(
  code: string,
  filename: string,
): { script: vm.Script; wrappedAsync: boolean } {
  const opts: vm.ScriptOptions = {
    filename,
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  };

  try {
    return { script: new vm.Script(code, opts), wrappedAsync: false };
  } catch (err) {
    if (!(err instanceof SyntaxError) || !/\bawait\b/.test(code)) {
      throw err;
    }

    try {
      const exprScript = new vm.Script(`(async () => { return (\n${code}\n); })()`, opts);
      return { script: exprScript, wrappedAsync: true };
    } catch {
      // continue to multi-statement handling
    }

    const trimmed = code.trimEnd().replace(/;+\s*$/, "");
    const splitIdx = Math.max(trimmed.lastIndexOf("\n"), trimmed.lastIndexOf(";"));
    if (splitIdx !== -1) {
      const prefix = trimmed.slice(0, splitIdx + 1);
      const lastStmt = trimmed.slice(splitIdx + 1).trim();
      if (
        lastStmt &&
        !/^(return|const|let|var|if|for|while|do|switch|try|throw|function|class|break|continue)\b/.test(
          lastStmt,
        )
      ) {
        try {
          const autoReturnScript = new vm.Script(
            `(async () => {\n${prefix}\nreturn (${lastStmt});\n})()`,
            opts,
          );
          return { script: autoReturnScript, wrappedAsync: true };
        } catch {
          // fall through to plain async IIFE
        }
      }
    }

    const blockScript = new vm.Script(`(async () => {\n${code}\n})()`, opts);
    return { script: blockScript, wrappedAsync: true };
  }
}

function resolveCwd(cwd?: string): string | null {
  if (!cwd) return null;
  const resolved = path.resolve(expandHomePath(cwd));
  return fs.existsSync(resolved) ? resolved : null;
}

export interface JsReplRuntimeOptions {
  extraGlobals?: Record<string, unknown>;
}

export class JsReplRuntime {
  private readonly sessions = new Map<string, JsReplSession>();
  private readonly liveChangeListeners = new Set<() => void>();
  private readonly extraGlobals: Record<string, unknown>;
  // Serialize evals so process.chdir(session.cwd) is race-free across concurrent calls.
  private evalQueue: Promise<unknown> = Promise.resolve();

  constructor(options: JsReplRuntimeOptions = {}) {
    this.extraGlobals = options.extraGlobals ?? {};
  }

  createSession(sessionId: string, cwd?: string): JsReplSession {
    const effectiveCwd = resolveCwd(cwd) || DEFAULT_CWD;
    const activeLogsRef: { current: string[] | null } = { current: null };
    const activeImagesRef: { current: EmittedImage[] | null } = { current: null };
    const sessionCwdRef = { current: effectiveCwd };

    const pushLog = (level: string, args: unknown[]): void => {
      if (!activeLogsRef.current) return;
      const line = level === "log" ? formatArgs(args) : `[${level}] ${formatArgs(args)}`;
      activeLogsRef.current.push(line);
    };

    const emitImage = (
      input: EmitImageInput,
      mimeType?: string,
    ): { ok: true; mimeType: string; bytes: number; index: number } => {
      const target = activeImagesRef.current;
      if (!target) {
        throw new Error("emitImage() can only be called during an active js_eval execution.");
      }
      if (target.length >= MAX_EMITTED_IMAGES) {
        throw new Error(`Maximum of ${MAX_EMITTED_IMAGES} images per js_eval call exceeded.`);
      }

      let data: string;
      let resolvedMime: string;
      let bytes: number;

      if (typeof input === "string") {
        const resolvedPath = path.resolve(sessionCwdRef.current, expandHomePath(input));
        const buf = fs.readFileSync(resolvedPath);
        if (buf.length > MAX_IMAGE_BYTES) {
          throw new Error(`Image exceeds ${MAX_IMAGE_BYTES} byte limit: ${resolvedPath}`);
        }
        data = buf.toString("base64");
        resolvedMime = mimeType || inferImageMimeType(resolvedPath, buf);
        bytes = buf.length;
      } else if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
        const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
        if (buf.length > MAX_IMAGE_BYTES) {
          throw new Error(`Image buffer exceeds ${MAX_IMAGE_BYTES} byte limit.`);
        }
        data = buf.toString("base64");
        resolvedMime = mimeType || inferImageMimeType(undefined, buf);
        bytes = buf.length;
      } else if (
        input &&
        typeof input === "object" &&
        "path" in input &&
        typeof input.path === "string"
      ) {
        const resolvedPath = path.resolve(sessionCwdRef.current, expandHomePath(input.path));
        const buf = fs.readFileSync(resolvedPath);
        if (buf.length > MAX_IMAGE_BYTES) {
          throw new Error(`Image exceeds ${MAX_IMAGE_BYTES} byte limit: ${resolvedPath}`);
        }
        data = buf.toString("base64");
        resolvedMime = mimeType || input.mimeType || inferImageMimeType(resolvedPath, buf);
        bytes = buf.length;
      } else if (
        input &&
        typeof input === "object" &&
        "data" in input &&
        typeof input.data === "string" &&
        "mimeType" in input &&
        typeof input.mimeType === "string"
      ) {
        const buf = Buffer.from(input.data, "base64");
        if (buf.length > MAX_IMAGE_BYTES) {
          throw new Error(`Image data exceeds ${MAX_IMAGE_BYTES} byte limit.`);
        }
        data = input.data;
        resolvedMime = mimeType || input.mimeType;
        bytes = buf.length;
      } else {
        throw new Error(
          "emitImage(input, mimeType?) expects a file path, Buffer/Uint8Array, { path, mimeType? }, or { data, mimeType }.",
        );
      }

      target.push({ data, mimeType: resolvedMime });
      return { ok: true, mimeType: resolvedMime, bytes, index: target.length - 1 };
    };

    const capturedConsole = {
      log: (...args: unknown[]) => pushLog("log", args),
      info: (...args: unknown[]) => pushLog("info", args),
      warn: (...args: unknown[]) => pushLog("warn", args),
      error: (...args: unknown[]) => pushLog("error", args),
      debug: (...args: unknown[]) => pushLog("debug", args),
      dir: (obj: unknown, opts?: util.InspectOptions) =>
        pushLog("dir", [util.inspect(obj, { depth: 4, colors: false, ...opts })]),
      table: (data: unknown) => pushLog("table", [util.inspect(data, { depth: 4, colors: false })]),
      time: () => {},
      timeEnd: () => {},
      clear: () => {},
    };

    const sandbox: Record<string, unknown> = {
      console: capturedConsole,
      emitImage,
      process,
      Buffer,
      URL,
      URLSearchParams,
      AbortController,
      AbortSignal,
      TextEncoder,
      TextDecoder,
      Event,
      EventTarget,
      MessageChannel,
      MessagePort,
      Headers: globalThis.Headers,
      Request: globalThis.Request,
      Response: globalThis.Response,
      fetch: globalThis.fetch,
      FormData: globalThis.FormData,
      Blob: globalThis.Blob,
      File: globalThis.File,
      crypto: globalThis.crypto,
      structuredClone: globalThis.structuredClone,
      atob: globalThis.atob,
      btoa: globalThis.btoa,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      setImmediate,
      clearImmediate,
      queueMicrotask,
      performance: globalThis.performance,
      require: module.createRequire(path.join(effectiveCwd, "__host_repl__.cjs")),
      __dirname: effectiveCwd,
      __filename: path.join(effectiveCwd, "__host_repl__.cjs"),
      $_: undefined,
      ...this.extraGlobals,
    };

    const ctx = vm.createContext(sandbox, {
      name: `host-repl:${sessionId}`,
      codeGeneration: { strings: true, wasm: true },
    });
    ctx.global = ctx;
    ctx.globalThis = ctx;

    const session: JsReplSession = {
      id: sessionId,
      get cwd() {
        return sessionCwdRef.current;
      },
      set cwd(next: string) {
        sessionCwdRef.current = next;
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      evalCount: 0,
      get activeLogs() {
        return activeLogsRef.current;
      },
      set activeLogs(logs: string[] | null) {
        activeLogsRef.current = logs;
      },
      get activeImages() {
        return activeImagesRef.current;
      },
      set activeImages(images: EmittedImage[] | null) {
        activeImagesRef.current = images;
      },
      context: ctx,
    };

    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, session);
    while (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    return session;
  }

  getSession(sessionId: string, cwd?: string): JsReplSession {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = this.createSession(sessionId, cwd);
    } else {
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, session);
      const resolved = resolveCwd(cwd);
      if (resolved) {
        this.setSessionCwd(session, resolved);
      }
    }
    return session;
  }

  private setSessionCwd(session: JsReplSession, resolved: string): void {
    session.cwd = resolved;
    session.context.require = module.createRequire(path.join(resolved, "__host_repl__.cjs"));
    session.context.__dirname = resolved;
    session.context.__filename = path.join(resolved, "__host_repl__.cjs");
  }

  reset({ session_id }: { session_id: string }) {
    if (typeof session_id !== "string" || !session_id.trim()) {
      throw new Error("Parameter 'session_id' must be a non-empty string.");
    }
    if (session_id === "*") {
      const count = this.sessions.size;
      this.sessions.clear();
      if (count > 0) this.notifyLiveChange();
      return { reset: "all", cleared_sessions: count };
    }
    const existed = this.sessions.delete(session_id);
    if (existed) this.notifyLiveChange();
    return { session_id, existed };
  }

  eval(params: JsEvalParams): Promise<JsEvalResult> {
    const run = () => this.evalSerialized(params);
    const next = this.evalQueue.then(run, run);
    this.evalQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async evalSerialized({
    code,
    session_id,
    cwd,
    timeout_ms,
    max_output_bytes,
  }: JsEvalParams): Promise<JsEvalResult> {
    if (typeof code !== "string" || !code.trim()) {
      throw new Error("Parameter 'code' must be a non-empty string.");
    }
    if (typeof session_id !== "string" || !session_id.trim()) {
      throw new Error("Parameter 'session_id' must be a non-empty string.");
    }

    const timeoutMs = clamp(timeout_ms, 500, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
    const maxOutputBytes = clamp(max_output_bytes, 1024, 2 * 1024 * 1024, DEFAULT_MAX_OUTPUT_BYTES);
    const session = this.getSession(session_id, cwd);
    session.evalCount += 1;
    session.updatedAt = Date.now();

    const logs: string[] = [];
    const emittedImages: EmittedImage[] = [];
    session.activeLogs = logs;
    session.activeImages = emittedImages;

    const startedAt = Date.now();
    const filename = `repl:${session.id}#${session.evalCount}.mjs`;

    let value: unknown;
    let errorText: string | null = null;
    let timedOut = false;

    const prevCwd = process.cwd();
    let chdirApplied = false;
    try {
      if (session.cwd && fs.existsSync(session.cwd)) {
        process.chdir(session.cwd);
        chdirApplied = true;
      }
      const { script } = compileScript(code, filename);
      let rawResult: unknown = script.runInContext(session.context, {
        timeout: timeoutMs,
        breakOnSigint: true,
      });

      if (
        rawResult &&
        (typeof rawResult === "object" || typeof rawResult === "function") &&
        typeof (rawResult as PromiseLike<unknown>).then === "function"
      ) {
        let timer: NodeJS.Timeout | undefined;
        try {
          rawResult = await Promise.race([
            rawResult,
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                reject(new Error(`JS REPL async evaluation timed out after ${timeoutMs}ms`));
              }, timeoutMs);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      value = rawResult;
      session.context.$_ = value;
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: string }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT"
      ) {
        timedOut = true;
      }
      errorText = err instanceof Error && err.stack ? err.stack : String(err);
    } finally {
      if (chdirApplied) {
        try {
          const afterCwd = process.cwd();
          if (afterCwd && afterCwd !== session.cwd && fs.existsSync(afterCwd)) {
            this.setSessionCwd(session, afterCwd);
          }
        } catch {
          // ignore if cwd became unavailable
        }
        try {
          process.chdir(prevCwd);
        } catch {
          // ignore restore failure
        }
      }
      session.activeLogs = null;
      session.activeImages = null;
    }

    const consoleRaw = logs.join("\n");
    const consoleOut = truncateText(consoleRaw, maxOutputBytes);

    const formattedValue =
      errorText === null
        ? util.inspect(value, {
            depth: 5,
            colors: false,
            maxArrayLength: 100,
            maxStringLength: 10_000,
          })
        : null;
    const valueOut =
      formattedValue !== null
        ? truncateText(formattedValue, maxOutputBytes)
        : { text: null, truncated: false };

    const cleanedCode = redactInline(code).trim();
    session.lastCode = cleanedCode.length > 240 ? `${cleanedCode.slice(0, 239)}…` : cleanedCode;
    session.lastOk = errorText === null;
    session.lastOutput =
      errorText !== null
        ? compactTail(errorText)
        : valueOut.text && valueOut.text !== "undefined"
          ? compactTail(valueOut.text)
          : compactTail(consoleOut.text);
    session.updatedAt = Date.now();
    this.notifyLiveChange();

    return {
      ok: errorText === null,
      session_id: session.id,
      eval_count: session.evalCount,
      cwd: session.cwd,
      duration_ms: Date.now() - startedAt,
      timed_out: timedOut,
      result: valueOut.text,
      result_truncated: valueOut.truncated,
      console: consoleOut.text,
      console_truncated: consoleOut.truncated,
      error: errorText,
      ...(emittedImages.length > 0
        ? { emitted_images: emittedImages.length, images: emittedImages }
        : {}),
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

  getLiveSessions(): LiveJsSession[] {
    return Array.from(this.sessions.values())
      .map((s) => ({
        session_id: s.id,
        cwd: s.cwd,
        eval_count: s.evalCount,
        created_at: s.createdAt,
        updated_at: s.updatedAt,
        ...(s.lastCode ? { last_code: s.lastCode } : {}),
        ...(s.lastOutput ? { last_output: s.lastOutput } : {}),
        ...(s.lastOk !== undefined ? { last_ok: s.lastOk } : {}),
      }))
      .sort((a, b) => b.updated_at - a.updated_at);
  }

  getStats() {
    return {
      active_sessions: this.sessions.size,
      sessions: Array.from(this.sessions.values()).map((s) => ({
        session_id: s.id,
        cwd: s.cwd,
        eval_count: s.evalCount,
        updated_at: new Date(s.updatedAt).toISOString(),
      })),
    };
  }
}
