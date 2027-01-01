import fs from "node:fs";
import path from "node:path";

export interface CallerIdentity {
  auth_type: "oauth" | "static_token" | "ui_session";
  client_id: string | null;
  client_name: string | null;
  alias?: string | null;
}

export interface AuditEntry {
  event?: string;
  node?: string;
  auth_type?: CallerIdentity["auth_type"];
  client_id?: string | null;
  client_name?: string | null;
  client_alias?: string | null;
  [key: string]: unknown;
  tool?: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  duration_ms?: number;
  out?: string;
  error?: string;
}

export class AuditLogger {
  private readonly enabled: boolean;
  private readonly logPath: string | null;

  constructor(stateDir: string | null | undefined, enabled = true) {
    this.enabled = enabled && Boolean(stateDir);
    this.logPath = stateDir ? path.join(stateDir, "audit.jsonl") : null;
  }

  getLogPath(): string | null {
    return this.logPath;
  }

  write(entry: AuditEntry): void {
    if (!this.enabled || !this.logPath) return;
    try {
      const record = {
        ts: new Date().toISOString(),
        ...entry,
      };
      fs.appendFileSync(this.logPath, `${JSON.stringify(record)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // Never break tool execution due to audit log I/O issues
    }
  }
}
