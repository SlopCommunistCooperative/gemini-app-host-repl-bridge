import { redactInline } from "../infra/audit-summary.js";

export interface LiveBgJob {
  job_id: string;
  command: string;
  cwd: string;
  pid: number | null;
  pty: boolean;
  started_at: number;
  tail?: string;
}

export interface LiveJsSession {
  session_id: string;
  cwd: string;
  eval_count: number;
  created_at: number;
  updated_at: number;
  last_code?: string;
  last_output?: string;
  last_ok?: boolean;
}

export interface NodeLiveState {
  bg_jobs: LiveBgJob[];
  js_sessions: LiveJsSession[];
  sent_at?: number;
}

const MAX_LIVE_ITEMS = 50;

function trimStr(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== "string") return undefined;
  const cleaned = redactInline(val).trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function finiteNum(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

export function normalizeNodeLiveState(raw: unknown, receivedAt?: number): NodeLiveState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { bg_jobs: [], js_sessions: [] };
  }
  const rec = raw as Record<string, unknown>;
  const sentAt = finiteNum(rec.sent_at);
  const skew = sentAt !== null && typeof receivedAt === "number" ? receivedAt - sentAt : 0;
  const bg_jobs: LiveBgJob[] = [];
  if (Array.isArray(rec.bg_jobs)) {
    for (const item of rec.bg_jobs.slice(0, MAX_LIVE_ITEMS)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const j = item as Record<string, unknown>;
      const job_id = trimStr(j.job_id, 128);
      if (!job_id) continue;
      const command = trimStr(j.command, 300) ?? "";
      const cwd = trimStr(j.cwd, 512) ?? "";
      const pid = finiteNum(j.pid);
      const pty = Boolean(j.pty);
      const rawStarted = finiteNum(j.started_at);
      const started_at = rawStarted !== null ? rawStarted + skew : (receivedAt ?? Date.now());
      const tail = trimStr(j.tail, 400);
      bg_jobs.push({
        job_id,
        command,
        cwd,
        pid,
        pty,
        started_at,
        ...(tail ? { tail } : {}),
      });
    }
  }

  const js_sessions: LiveJsSession[] = [];
  if (Array.isArray(rec.js_sessions)) {
    for (const item of rec.js_sessions.slice(0, MAX_LIVE_ITEMS)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const s = item as Record<string, unknown>;
      const session_id = trimStr(s.session_id, 128);
      if (!session_id) continue;
      const cwd = trimStr(s.cwd, 512) ?? "";
      const eval_count = Math.max(0, Math.floor(finiteNum(s.eval_count) ?? 0));
      const rawUpdated = finiteNum(s.updated_at);
      const updated_at = rawUpdated !== null ? rawUpdated + skew : (receivedAt ?? Date.now());
      const rawCreated = finiteNum(s.created_at);
      const created_at = rawCreated !== null ? rawCreated + skew : updated_at;
      const last_code = trimStr(s.last_code, 240);
      const last_output = trimStr(s.last_output, 400);
      const last_ok = typeof s.last_ok === "boolean" ? s.last_ok : undefined;
      js_sessions.push({
        session_id,
        cwd,
        eval_count,
        created_at,
        updated_at,
        ...(last_code ? { last_code } : {}),
        ...(last_output ? { last_output } : {}),
        ...(last_ok !== undefined ? { last_ok } : {}),
      });
    }
  }

  bg_jobs.sort((a, b) => b.started_at - a.started_at);
  js_sessions.sort((a, b) => b.updated_at - a.updated_at);
  return { bg_jobs, js_sessions };
}
