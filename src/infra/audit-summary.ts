const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_RE = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|[@-Z\\\\-_])`,
  "g",
);

const MAX_OUT_CHARS = 300;
const MAX_OUT_LINES = 6;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

export function redactInline(s: string): string {
  return s
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]")
    .replace(/Basic\s+[A-Za-z0-9+/=]{6,}/gi, "Basic [REDACTED]")
    .replace(
      /((?:password|passwd|token|secret|api_key|apikey|auth_token|node_token|client_secret)\s*[:=]\s*['"]?)[^\s'"&;]+/gi,
      "$1[REDACTED]",
    )
    .replace(/\b(?:at|rt|sec)_[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED_GH_TOKEN]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]");
}

export function compactTail(raw: string): string | undefined {
  const cleaned = stripAnsi(raw).replace(/\r\n?/g, "\n");
  const lines = cleaned
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return undefined;

  const picked: string[] = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0 && picked.length < MAX_OUT_LINES; i--) {
    const line = lines[i] ?? "";
    const add = line.length + (picked.length > 0 ? 1 : 0);
    if (picked.length > 0 && total + add > MAX_OUT_CHARS) break;
    if (picked.length === 0 && line.length > MAX_OUT_CHARS) {
      picked.push(`${line.slice(0, MAX_OUT_CHARS - 1)}…`);
      break;
    }
    picked.push(line);
    total += add;
  }
  picked.reverse();
  const joined = redactInline(picked.join("\n")).trim();
  return joined || undefined;
}

/**
 * Extracts a concise, ANSI-stripped, secret-redacted output summary from a tool result payload
 * for audit logs and the fleet dashboard's device screens.
 */
export function summarizeAuditOutput(
  toolName: string,
  payload: unknown,
  ok?: boolean,
): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const p = payload as Record<string, unknown>;
  const failed = ok === false || p.ok === false;
  const errText = typeof p.error === "string" ? p.error : "";

  switch (toolName) {
    case "shell_exec": {
      const stdout = typeof p.stdout === "string" ? p.stdout : "";
      const stderr = typeof p.stderr === "string" ? p.stderr : "";
      if (failed) {
        return (
          compactTail(stderr) ??
          compactTail(stdout) ??
          compactTail(errText) ??
          (p.timed_out === true
            ? "timed out"
            : typeof p.exit_code === "number"
              ? `exit ${p.exit_code}`
              : typeof p.signal === "string"
                ? `signal ${p.signal}`
                : undefined)
        );
      }
      return compactTail(stdout) ?? compactTail(stderr);
    }
    case "js_eval": {
      const consoleOut = typeof p.console === "string" ? p.console : "";
      const resultStr = typeof p.result === "string" ? p.result : "";
      if (failed) {
        return (
          compactTail(errText) ??
          compactTail(consoleOut) ??
          (p.timed_out === true ? "timed out" : undefined)
        );
      }
      if (resultStr && resultStr !== "undefined") {
        return compactTail(resultStr);
      }
      const fromConsole = compactTail(consoleOut);
      if (fromConsole) return fromConsole;
      if (typeof p.emitted_images === "number" && p.emitted_images > 0) {
        return `[${p.emitted_images} image${p.emitted_images === 1 ? "" : "s"}]`;
      }
      return undefined;
    }
    case "shell_bg_start": {
      if (failed) return compactTail(errText);
      if (typeof p.job_id === "string") {
        return typeof p.pid === "number" ? `pid ${p.pid} (${p.job_id})` : p.job_id;
      }
      return undefined;
    }
    case "shell_bg_status": {
      if (failed) return compactTail(errText);
      if (Array.isArray(p.jobs)) {
        return `${p.jobs.length} job${p.jobs.length === 1 ? "" : "s"}`;
      }
      const stdout = typeof p.stdout === "string" ? p.stdout : "";
      const stderr = typeof p.stderr === "string" ? p.stderr : "";
      if (p.running === true) {
        return (
          compactTail(stdout) ?? (typeof p.pid === "number" ? `running (pid ${p.pid})` : "running")
        );
      }
      if (p.running === false) {
        return (
          compactTail(stderr) ??
          compactTail(stdout) ??
          (typeof p.exit_code === "number" ? `exit ${p.exit_code}` : "done")
        );
      }
      return undefined;
    }
    case "shell_bg_input": {
      if (failed) return compactTail(errText);
      const stdout = typeof p.stdout === "string" ? p.stdout : "";
      const stderr = typeof p.stderr === "string" ? p.stderr : "";
      return (
        compactTail(stdout) ??
        compactTail(stderr) ??
        (p.running === false && typeof p.exit_code === "number"
          ? `exit ${p.exit_code}`
          : typeof p.job_id === "string"
            ? `sent to ${p.job_id}`
            : undefined)
      );
    }
    case "shell_bg_kill": {
      if (failed) return compactTail(errText);
      return typeof p.job_id === "string" ? `killed ${p.job_id}` : undefined;
    }
    case "read_image": {
      if (failed) return compactTail(errText);
      if (typeof p.mimeType === "string" && typeof p.bytes === "number") {
        const size = p.bytes >= 1024 ? `${Math.round(p.bytes / 1024)} KB` : `${p.bytes} B`;
        return `${p.mimeType} (${size})`;
      }
      return undefined;
    }
    case "host_status": {
      if (failed) return compactTail(errText);
      if (typeof p.hostname === "string") {
        return typeof p.platform === "string" ? `${p.hostname} (${p.platform})` : p.hostname;
      }
      return undefined;
    }
    case "list_nodes": {
      if (typeof p.online_count === "number" && typeof p.total === "number") {
        return `${p.online_count}/${p.total} online`;
      }
      return undefined;
    }
    default:
      return failed ? compactTail(errText) : undefined;
  }
}

/** Extracts an audit output summary from an MCP CallToolResult object. */
export function extractOutputFromMcpResult(toolName: string, result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const r = result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
  const first = r.content?.[0];
  if (first?.type !== "text" || typeof first.text !== "string") return undefined;
  try {
    const parsed = JSON.parse(first.text);
    return summarizeAuditOutput(toolName, parsed, !r.isError);
  } catch {
    return compactTail(first.text);
  }
}
