import os from "node:os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { NodeRegistry } from "../hub/registry.js";
import type { AuditLogger, CallerIdentity } from "../infra/audit.js";
import { extractOutputFromMcpResult, summarizeAuditOutput } from "../infra/audit-summary.js";
import { BgWakeManager, type RemoteBgStatusPayload } from "../runtime/bg-wake.js";
import { attachEphemeralImageUrls, type EphemeralImageStore } from "../runtime/ephemeral-images.js";
import { readImageFile } from "../runtime/image.js";
import type { JsReplRuntime } from "../runtime/js-repl.js";
import type { ShellRuntime } from "../runtime/shell.js";
import type { ShellEnvStatus } from "../runtime/shell-env.js";
import type { UpstreamServerStatus } from "./upstream/manager.js";

export const SERVER_INFO = {
  name: "gemini-host-repl-bridge",
  version: "1.0.0",
} as const;

export interface McpServerDeps {
  shellRuntime: ShellRuntime;
  jsRepl: JsReplRuntime;
  auditLogger?: AuditLogger;
  startedAt?: number;
  port?: number | null;
  shellEnvReady?: Promise<ShellEnvStatus> | null;
  getShellEnvStatus?: () => ShellEnvStatus;
  getUpstreamMcpStatus?: () => UpstreamServerStatus[];
  nodeRegistry?: NodeRegistry;
  bgWakeManager?: BgWakeManager;
  localNodeId?: string;
  ephemeralImages?: EphemeralImageStore;
  publicUrl?: string;
}

function summarizeForAudit(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === "shell_exec" || name === "shell_bg_start") {
    return {
      node: args.node ?? null,
      command: String(args.command ?? ""),
      cwd: args.cwd ?? null,
      session_id: args.session_id ?? null,
      ...(name === "shell_bg_start" && args.pty ? { pty: true } : {}),
      ...(name === "shell_bg_start" && args.notify_on_exit ? { notify_on_exit: true } : {}),
    };
  }
  if (name === "shell_bg_input") {
    return {
      node: args.node ?? null,
      job_id: args.job_id ?? null,
      input: args.sensitive ? "[REDACTED]" : String(args.input ?? ""),
      ...(args.sensitive ? { sensitive: true } : {}),
    };
  }
  if (name === "js_eval") {
    return {
      node: args.node ?? null,
      code: String(args.code ?? ""),
      session_id: args.session_id ?? null,
      cwd: args.cwd ?? null,
    };
  }
  if (name === "read_image") {
    return {
      node: args.node ?? null,
      path: String(args.path ?? ""),
      mime_type: args.mime_type ?? null,
    };
  }
  return args;
}

function jsonToolResult(payload: unknown, isError = false): CallToolResult {
  return {
    isError,
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function parseJsonToolResult(result: CallToolResult): Record<string, unknown> | null {
  const first = result.content?.[0];
  if (first?.type !== "text") return null;
  try {
    const parsed = JSON.parse(first.text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function callerAuditFields(caller?: CallerIdentity): Partial<CallerIdentity> & {
  client_alias?: string;
} {
  if (!caller) return {};
  return {
    auth_type: caller.auth_type,
    ...(caller.client_id ? { client_id: caller.client_id } : {}),
    ...(caller.client_name ? { client_name: caller.client_name } : {}),
    ...(caller.alias ? { client_alias: caller.alias } : {}),
  };
}

function extractCaller(extra?: {
  authInfo?: { extra?: Record<string, unknown> };
}): CallerIdentity | undefined {
  const raw = extra?.authInfo?.extra?.caller;
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Partial<CallerIdentity>;
  if (
    candidate.auth_type !== "oauth" &&
    candidate.auth_type !== "static_token" &&
    candidate.auth_type !== "ui_session"
  ) {
    return undefined;
  }
  return {
    auth_type: candidate.auth_type,
    client_id: typeof candidate.client_id === "string" ? candidate.client_id : null,
    client_name: typeof candidate.client_name === "string" ? candidate.client_name : null,
    alias: typeof candidate.alias === "string" ? candidate.alias : null,
  };
}

export function createLocalToolExecutor(
  deps: Omit<McpServerDeps, "nodeRegistry">,
): (
  toolName: string,
  args: Record<string, unknown>,
  caller?: CallerIdentity,
) => Promise<CallToolResult> {
  const {
    shellRuntime,
    jsRepl,
    auditLogger,
    startedAt = Date.now(),
    port = null,
    shellEnvReady = null,
    getShellEnvStatus,
    getUpstreamMcpStatus,
    bgWakeManager,
    localNodeId = "local",
  } = deps;

  return async (
    toolName: string,
    args: Record<string, unknown>,
    caller?: CallerIdentity,
  ): Promise<CallToolResult> => {
    const callStarted = Date.now();
    if (shellEnvReady) {
      await shellEnvReady;
    }
    try {
      let payload: unknown;
      let isError = false;

      switch (toolName) {
        case "shell_exec": {
          const res = await shellRuntime.exec(
            args as unknown as Parameters<ShellRuntime["exec"]>[0],
          );
          payload = res;
          isError = !res.ok;
          break;
        }
        case "shell_session_reset": {
          const sid = typeof args.session_id === "string" ? args.session_id : "";
          payload = shellRuntime.resetSession(sid);
          break;
        }
        case "shell_bg_start": {
          const { notify_on_exit, wake_note, wake_tail_bytes, ...bgArgs } = args;
          const wantWake = notify_on_exit === true;
          if (wantWake) {
            if (!bgWakeManager) {
              throw new Error("Wake-on-exit manager is not available on this server.");
            }
            bgWakeManager.assertConfigured();
          }
          const started = await shellRuntime.startBackground(
            bgArgs as unknown as Parameters<ShellRuntime["startBackground"]>[0],
          );
          if (wantWake && bgWakeManager) {
            const wake = bgWakeManager.armLocal({
              shellRuntime,
              jobId: started.job_id,
              node: localNodeId,
              wakeNote: typeof wake_note === "string" ? wake_note : undefined,
              wakeTailBytes: typeof wake_tail_bytes === "number" ? wake_tail_bytes : undefined,
            });
            payload = { ...started, wake };
          } else {
            payload = started;
          }
          break;
        }
        case "shell_bg_status": {
          const status = shellRuntime.getBackgroundStatus(
            args as unknown as Parameters<ShellRuntime["getBackgroundStatus"]>[0],
          );
          if (!("jobs" in status) && bgWakeManager) {
            const wake = bgWakeManager.getRecord(localNodeId, status.job_id);
            payload = wake ? { ...status, wake } : status;
          } else {
            payload = status;
          }
          break;
        }
        case "shell_bg_input": {
          payload = await shellRuntime.sendBackgroundInput(
            args as unknown as Parameters<ShellRuntime["sendBackgroundInput"]>[0],
          );
          break;
        }
        case "shell_bg_kill": {
          payload = shellRuntime.killBackground(
            args as unknown as Parameters<ShellRuntime["killBackground"]>[0],
          );
          break;
        }
        case "js_eval": {
          const { images, ...res } = await jsRepl.eval(
            args as unknown as Parameters<JsReplRuntime["eval"]>[0],
          );
          const out = summarizeAuditOutput(toolName, res, res.ok);
          auditLogger?.write({
            tool: toolName,
            args: summarizeForAudit(toolName, args),
            ok: res.ok,
            duration_ms: Date.now() - callStarted,
            ...(out ? { out } : {}),
            ...callerAuditFields(caller),
          });
          const content: CallToolResult["content"] = [
            { type: "text", text: JSON.stringify(res, null, 2) },
            ...(images ?? []).map((img) => ({
              type: "image" as const,
              data: img.data,
              mimeType: img.mimeType,
            })),
          ];
          return { isError: !res.ok, content };
        }
        case "js_reset": {
          payload = jsRepl.reset(args as unknown as Parameters<JsReplRuntime["reset"]>[0]);
          break;
        }
        case "read_image": {
          const rawPath = typeof args.path === "string" ? args.path : "";
          const mimeType = typeof args.mime_type === "string" ? args.mime_type : undefined;
          const img = readImageFile(rawPath, { mimeType });
          const meta = {
            ok: true,
            path: img.path,
            mimeType: img.mimeType,
            bytes: img.bytes,
          };
          const out = summarizeAuditOutput(toolName, meta, true);
          auditLogger?.write({
            tool: toolName,
            args: summarizeForAudit(toolName, args),
            ok: true,
            duration_ms: Date.now() - callStarted,
            ...(out ? { out } : {}),
            ...callerAuditFields(caller),
          });
          return {
            isError: false,
            content: [
              { type: "text", text: JSON.stringify(meta, null, 2) },
              { type: "image", data: img.data, mimeType: img.mimeType },
            ],
          };
        }
        case "host_status": {
          payload = {
            ok: true,
            server: SERVER_INFO,
            node_version: process.version,
            platform: process.platform,
            arch: process.arch,
            hostname: os.hostname(),
            user: os.userInfo().username,
            home: os.homedir(),
            pid: process.pid,
            port,
            uptime_ms: Date.now() - startedAt,
            shell_env: getShellEnvStatus ? getShellEnvStatus() : null,
            shell: shellRuntime.getStats(),
            js_repl: jsRepl.getStats(),
            upstream_mcp: getUpstreamMcpStatus ? getUpstreamMcpStatus() : [],
            wake_mailer: bgWakeManager ? bgWakeManager.getStatus() : null,
          };
          break;
        }
        default:
          throw new Error(`Unknown tool: ${toolName}`);
      }

      const out = summarizeAuditOutput(toolName, payload, !isError);
      auditLogger?.write({
        tool: toolName,
        args: summarizeForAudit(toolName, args),
        ok: !isError,
        duration_ms: Date.now() - callStarted,
        ...(out ? { out } : {}),
        ...callerAuditFields(caller),
      });
      return jsonToolResult(payload, isError);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      auditLogger?.write({
        tool: toolName,
        args: summarizeForAudit(toolName, args),
        ok: false,
        error,
        duration_ms: Date.now() - callStarted,
        ...callerAuditFields(caller),
      });
      return jsonToolResult({ ok: false, error }, true);
    }
  };
}

export function createMcpServer(deps: McpServerDeps): McpServer {
  const { auditLogger, nodeRegistry } = deps;
  const hubEnabled = Boolean(nodeRegistry?.enabled);
  const wakeManager = deps.bgWakeManager ?? new BgWakeManager({ auditLogger });
  const resolvedLocalNodeId =
    deps.localNodeId ??
    (hubEnabled && nodeRegistry
      ? (nodeRegistry.localNodeId ?? nodeRegistry.defaultNodeId ?? "local")
      : "local");
  const executeLocal = createLocalToolExecutor({
    ...deps,
    bgWakeManager: wakeManager,
    localNodeId: resolvedLocalNodeId,
  });

  const server = new McpServer(SERVER_INFO, {
    instructions:
      "Unsandboxed host shell and persistent Node.js REPL with integrated upstream MCP tools. " +
      "Inside js_eval, use the global `mcp` object (`mcp.status()`, `await mcp.search(query?)`, `await mcp.describe(server, tool?)`, `await mcp.<server>.<tool>(args)`, `await mcp.auth(server)`, `await mcp.reload()`). " +
      "Upstream MCP servers are configured in ~/.local/share/host-repl-mcp/mcp-servers.json (or HOST_REPL_MCP_CONFIG)." +
      (hubEnabled
        ? " Multi-node Hub mode is active: call list_nodes to inspect available nodes and pass optional `node` on any tool to target a remote node."
        : ""),
  });

  const executeToolInner = async (
    toolName: string,
    rawArgs: Record<string, unknown>,
    caller?: CallerIdentity,
  ): Promise<CallToolResult> => {
    if (hubEnabled && nodeRegistry) {
      const requestedNode = typeof rawArgs.node === "string" ? rawArgs.node : undefined;
      let targetNodeId: string;
      try {
        targetNodeId = nodeRegistry.resolveNodeId(requestedNode);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return jsonToolResult({ ok: false, error }, true);
      }

      const { node: _omitted, ...forwardArgs } = rawArgs;
      if (!nodeRegistry.isLocalNode(targetNodeId)) {
        const callStarted = Date.now();
        try {
          if (toolName === "shell_bg_start") {
            const { notify_on_exit, wake_note, wake_tail_bytes, ...remoteBgArgs } = forwardArgs;
            const wantWake = notify_on_exit === true;
            if (wantWake) {
              wakeManager.assertConfigured();
            }
            const result = await nodeRegistry.dispatch(targetNodeId, toolName, remoteBgArgs);
            const out = extractOutputFromMcpResult(toolName, result);
            auditLogger?.write({
              tool: toolName,
              node: targetNodeId,
              args: summarizeForAudit(toolName, rawArgs),
              ok: !result.isError,
              duration_ms: Date.now() - callStarted,
              ...(out ? { out } : {}),
              ...callerAuditFields(caller),
            });
            if (!result.isError && wantWake) {
              const parsed = parseJsonToolResult(result);
              const jobId = typeof parsed?.job_id === "string" ? parsed.job_id : "";
              if (jobId) {
                const wake = wakeManager.armRemote({
                  jobId,
                  node: targetNodeId,
                  command:
                    typeof parsed?.command === "string"
                      ? parsed.command
                      : String(remoteBgArgs.command ?? ""),
                  cwd: typeof parsed?.cwd === "string" ? parsed.cwd : undefined,
                  wakeNote: typeof wake_note === "string" ? wake_note : undefined,
                  wakeTailBytes: typeof wake_tail_bytes === "number" ? wake_tail_bytes : undefined,
                  pollStatus: async (id, tailBytes) => {
                    const statusRes = await nodeRegistry.dispatch(targetNodeId, "shell_bg_status", {
                      job_id: id,
                      tail_bytes: tailBytes,
                    });
                    if (statusRes.isError) {
                      const errPayload = parseJsonToolResult(statusRes);
                      throw new Error(
                        typeof errPayload?.error === "string"
                          ? errPayload.error
                          : "Remote shell_bg_status failed",
                      );
                    }
                    const statusObj = parseJsonToolResult(statusRes);
                    if (!statusObj || typeof statusObj.running !== "boolean") {
                      throw new Error("Invalid remote shell_bg_status response");
                    }
                    return statusObj as unknown as RemoteBgStatusPayload;
                  },
                });
                return jsonToolResult({ ...parsed, wake }, false);
              }
            }
            return result;
          }

          const result = await nodeRegistry.dispatch(targetNodeId, toolName, forwardArgs);
          const out = extractOutputFromMcpResult(toolName, result);
          auditLogger?.write({
            tool: toolName,
            node: targetNodeId,
            args: summarizeForAudit(toolName, rawArgs),
            ok: !result.isError,
            duration_ms: Date.now() - callStarted,
            ...(out ? { out } : {}),
            ...callerAuditFields(caller),
          });
          if (
            toolName === "shell_bg_status" &&
            !result.isError &&
            typeof forwardArgs.job_id === "string"
          ) {
            const wake = wakeManager.getRecord(targetNodeId, forwardArgs.job_id);
            if (wake) {
              const parsed = parseJsonToolResult(result);
              if (parsed) {
                return jsonToolResult({ ...parsed, wake }, false);
              }
            }
          }
          return result;
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          auditLogger?.write({
            tool: toolName,
            node: targetNodeId,
            args: summarizeForAudit(toolName, rawArgs),
            ok: false,
            error,
            duration_ms: Date.now() - callStarted,
            ...callerAuditFields(caller),
          });
          return jsonToolResult({ ok: false, node: targetNodeId, error }, true);
        }
      }
      return executeLocal(toolName, forwardArgs, caller);
    }

    return executeLocal(toolName, rawArgs, caller);
  };

  const mergeAttachedImage = (
    shellResult: CallToolResult,
    imgResult: CallToolResult,
    attachPath: string,
  ): CallToolResult => {
    const imgContent = Array.isArray(imgResult.content) ? imgResult.content : [];
    const imageBlocks = imgContent.filter((item) => item?.type === "image");
    const imgMeta = parseJsonToolResult(imgResult);
    const nextContent = Array.isArray(shellResult.content) ? [...shellResult.content] : [];

    const extra: Record<string, unknown> = {};
    if (!imgResult.isError && imageBlocks.length > 0) {
      if (imgMeta) {
        const { ok: _ok, ...rest } = imgMeta;
        extra.attached_image = rest;
      } else {
        extra.attached_image = { path: attachPath };
      }
    } else {
      extra.attached_image_error =
        typeof imgMeta?.error === "string" && imgMeta.error.length > 0
          ? imgMeta.error
          : `Failed to read attached image: ${attachPath}`;
    }

    const firstTextIdx = nextContent.findIndex((item) => item?.type === "text");
    let merged = false;
    if (firstTextIdx !== -1) {
      const textItem = nextContent[firstTextIdx];
      if (textItem && textItem.type === "text") {
        try {
          const parsed = JSON.parse(textItem.text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            nextContent[firstTextIdx] = {
              ...textItem,
              text: JSON.stringify({ ...(parsed as Record<string, unknown>), ...extra }, null, 2),
            };
            merged = true;
          }
        } catch {
          // Fall through to append JSON text block.
        }
      }
    }
    if (!merged) {
      nextContent.push({ type: "text", text: JSON.stringify(extra, null, 2) });
    }
    if (!imgResult.isError && imageBlocks.length > 0) {
      nextContent.push(...imageBlocks);
    }

    return {
      ...shellResult,
      content: nextContent,
    };
  };

  const executeTool = async (
    toolName: string,
    rawArgs: Record<string, unknown>,
    caller?: CallerIdentity,
  ): Promise<CallToolResult> => {
    let result: CallToolResult;
    if (
      toolName === "shell_exec" &&
      typeof rawArgs.attach_image_path === "string" &&
      rawArgs.attach_image_path.trim().length > 0
    ) {
      const attachPath = rawArgs.attach_image_path.trim();
      const { attach_image_path: _omittedAttach, ...shellArgs } = rawArgs;
      result = await executeToolInner(toolName, shellArgs, caller);
      const imgArgs: Record<string, unknown> = { path: attachPath };
      if (typeof rawArgs.node === "string") {
        imgArgs.node = rawArgs.node;
      }
      const imgResult = await executeToolInner("read_image", imgArgs, caller);
      result = mergeAttachedImage(result, imgResult, attachPath);
    } else {
      result = await executeToolInner(toolName, rawArgs, caller);
    }
    if (deps.ephemeralImages && deps.publicUrl) {
      return attachEphemeralImageUrls(result, deps.ephemeralImages, deps.publicUrl);
    }
    return result;
  };

  const withNodeParam = <T extends Record<string, z.ZodTypeAny>>(schema: T) =>
    hubEnabled
      ? {
          ...schema,
          node: z
            .string()
            .optional()
            .describe("Optional target node ID (call list_nodes to see available nodes)."),
        }
      : schema;

  if (hubEnabled && nodeRegistry) {
    server.registerTool(
      "list_nodes",
      {
        description:
          "List all configured nodes in this multi-node Hub (local, reverse-tunnel agents, HTTP upstreams, SSH servers) with online status, capabilities, and metadata.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {},
      },
      async (_args, extra) => {
        const callStarted = Date.now();
        const payload = { ok: true, ...nodeRegistry.listNodes() };
        const out = summarizeAuditOutput("list_nodes", payload, true);
        auditLogger?.write({
          tool: "list_nodes",
          ok: true,
          duration_ms: Date.now() - callStarted,
          ...(out ? { out } : {}),
          ...callerAuditFields(extractCaller(extra)),
        });
        return jsonToolResult(payload);
      },
    );
  }

  server.registerTool(
    "shell_exec",
    {
      description:
        "Execute an unsandboxed shell command directly on the host machine (outside the client sandbox). On Windows, PowerShell runs via UTF-8 -EncodedCommand automatically. Args: { command (required), cwd?, env?, session_id?, timeout_ms?, shell?, login?, max_output_bytes?, attach_image_path? }. Prefer passing cwd (or a unique session_id to persist cwd/env across calls) instead of prefixing commands with cd.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: withNodeParam({
        command: z.string().describe("Shell command or multi-line script to execute."),
        cwd: z
          .string()
          .optional()
          .describe(
            "Optional working directory (supports ~). Overrides session cwd for this call and updates the session cwd if session_id is set.",
          ),
        env: z
          .record(z.string())
          .optional()
          .describe("Optional environment variables to merge into the command environment."),
        session_id: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional identifiable session ID (unique to this task or agent) to persist cwd and env across calls. Omit for a stateless command.",
          ),
        timeout_ms: z
          .number()
          .int()
          .optional()
          .describe("Execution timeout in milliseconds (default 30000, max 600000)."),
        shell: z
          .string()
          .optional()
          .describe("Optional shell binary path (default: $SHELL or /bin/zsh)."),
        login: z
          .boolean()
          .optional()
          .describe(
            "Whether to run as a login shell (-lc). Defaults to false when the interactive shell environment snapshot was loaded at startup (preserving rc PATH order), or true otherwise.",
          ),
        max_output_bytes: z
          .number()
          .int()
          .optional()
          .describe("Max bytes captured for stdout and stderr each (default 65536)."),
        attach_image_path: z
          .string()
          .optional()
          .describe(
            "Optional image file path on the target host to read and attach as an image block + ephemeral download_url after the command finishes (eliminating a separate read_image call).",
          ),
      }),
    },
    (args, extra) => executeTool("shell_exec", args, extractCaller(extra)),
  );

  server.registerTool(
    "shell_session_reset",
    {
      description:
        "Reset a stateful shell session's saved working directory and environment variables. Args: { session_id (required) } (pass '*' to clear all sessions).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: withNodeParam({
        session_id: z
          .string()
          .min(1)
          .describe("Session ID to reset (use '*' to clear all sessions)."),
      }),
    },
    (args, extra) => executeTool("shell_session_reset", args, extractCaller(extra)),
  );

  server.registerTool(
    "shell_bg_start",
    {
      description:
        "Start a long-running unsandboxed background shell process (e.g. dev server, watch build, slow verify/test) and return its job_id and pid. Set notify_on_exit=true to send a wake-up email ([REPL-DONE:<job_id>]) when the job exits (works for both local and remote nodes via the Hub) so a temporary per-job Gmail monitor can resume the current Gemini session automatically. Args: { command (required), cwd?, env?, session_id?, shell?, login?, notify_on_exit?, wake_note?, wake_tail_bytes? }.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: withNodeParam({
        command: z.string().describe("Command to run in the background."),
        cwd: z.string().optional().describe("Optional working directory."),
        env: z.record(z.string()).optional().describe("Optional extra environment variables."),
        session_id: z
          .string()
          .optional()
          .describe("Optional shell session_id whose cwd/env should be inherited."),
        shell: z.string().optional().describe("Optional shell binary path."),
        login: z
          .boolean()
          .optional()
          .describe(
            "Run as login shell (-lc). Defaults to false when startup shell environment snapshot is loaded, or true otherwise.",
          ),
        pty: z
          .boolean()
          .optional()
          .describe(
            "Allocate a pseudo-terminal (PTY) via node-pty for interactive commands (e.g. sudo, ssh, password/TOTP prompts). Defaults to false.",
          ),
        notify_on_exit: z
          .boolean()
          .optional()
          .describe(
            "If true, send a wake-up email with subject '[REPL-DONE:<job_id>]' via Hub SMTP when this job finishes, returning the exact gmail_filter to register as a temporary per-job schedule.",
          ),
        wake_note: z
          .string()
          .optional()
          .describe(
            "Optional continuation note or next-step instructions embedded in the wake-up email body.",
          ),
        wake_tail_bytes: z
          .number()
          .int()
          .optional()
          .describe(
            "Max trailing bytes of stdout/stderr included in the wake-up email (default 8192, max 32768).",
          ),
      }),
    },
    (args, extra) => executeTool("shell_bg_start", args, extractCaller(extra)),
  );

  server.registerTool(
    "shell_bg_status",
    {
      description:
        "Inspect status and recent stdout/stderr of a background shell job, or list all tracked jobs when job_id is omitted. Args: { job_id?, tail_bytes? }.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: withNodeParam({
        job_id: z
          .string()
          .optional()
          .describe("Background job ID returned by shell_bg_start. Omit to list all jobs."),
        tail_bytes: z
          .number()
          .int()
          .optional()
          .describe("Max trailing bytes of stdout/stderr to return (default 16384)."),
      }),
    },
    (args, extra) => executeTool("shell_bg_status", args, extractCaller(extra)),
  );

  server.registerTool(
    "shell_bg_input",
    {
      description:
        "Send input (text, password/TOTP, confirmation, or control characters) to a running background shell job and return newly produced output. Works best with jobs started with pty=true. Args: { job_id (required), input (required), append_newline?, wait_ms?, sensitive? }.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: withNodeParam({
        job_id: z.string().describe("Running background job ID returned by shell_bg_start."),
        input: z
          .string()
          .describe("Text or control sequence (e.g. '\u0003' for Ctrl+C) to send to the job."),
        append_newline: z
          .boolean()
          .optional()
          .describe("Append Enter (CR for PTY, LF for pipe) after input (default true)."),
        wait_ms: z
          .number()
          .int()
          .optional()
          .describe("Milliseconds to wait for output after writing (default 1500, max 30000)."),
        sensitive: z
          .boolean()
          .optional()
          .describe("If true, redact input in audit logs (use for passwords or TOTP codes)."),
      }),
    },
    (args, extra) => executeTool("shell_bg_input", args, extractCaller(extra)),
  );

  server.registerTool(
    "shell_bg_kill",
    {
      description:
        "Terminate a background shell job and its process group. Args: { job_id (required), signal? }.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: withNodeParam({
        job_id: z.string().describe("Background job ID to terminate."),
        signal: z
          .enum(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP"])
          .optional()
          .describe("Signal to send (default SIGTERM)."),
      }),
    },
    (args, extra) => executeTool("shell_bg_kill", args, extractCaller(extra)),
  );

  server.registerTool(
    "js_eval",
    {
      description:
        "Evaluate JavaScript in a persistent unsandboxed Node.js REPL session (vm.Context) with full Node built-ins (require, dynamic import, fetch, fs, child_process), top-level await, console capture, and integrated upstream MCP servers via global `mcp`. " +
        "Args: { code (required), session_id (required), cwd?, timeout_ms?, max_output_bytes? }. " +
        "Upstream MCP API inside js_eval: " +
        "(1) Discover: `mcp.status()`, `await mcp.search(query?)`, `await mcp.describe(server, tool?)` (returns compact TS signatures; lazy-connected & cached). " +
        "(2) Call: `await mcp.<server>.<tool>(args, opts?)` (hyphens/dots sanitized to `_`) or `await mcp.call(server, rawTool, args, opts?)`; auto-unwraps `structuredContent` or JSON text (raw MCP result on `.$raw`; pass `{ raw: true, throwOnError: false }` to override; throws on `isError: true` by default). " +
        "(3) Manage/OAuth: `await mcp.auth(server)` (starts OAuth 2.1 browser flow & returns `{ authorized, authorization_url, browser_opened }`), `await mcp.connect(server)`, `await mcp.disconnect(server)`, `await mcp.reload()`. " +
        "Config file: `~/.local/share/host-repl-mcp/mcp-servers.json` (`{ mcpServers: { name: { command, args, env?, idleTimeoutMs? } | { url, headers?, auth?: 'oauth', idleTimeoutMs? } } }`), call `await mcp.reload()` after edits. " +
        "Images: upstream MCP image blocks are auto-saved to disk and returned as `res.images: [{ path, mimeType, bytes }]`; call `emitImage(path | Buffer | res.images[0], mimeType?)` inside js_eval to attach native MCP image blocks to this tool response. " +
        "Prefer js_eval over shell_exec for JSON/multi-file edits; `cwd` sets process.cwd(), __dirname, and relative require(); persist values via globalThis.x or bare x = ...; last result is in `$_`.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: withNodeParam({
        code: z.string().describe("JavaScript code to evaluate."),
        session_id: z
          .string()
          .min(1)
          .describe(
            "Required identifiable REPL session ID (unique to this task or agent). Agents using the same session_id share the same VM context.",
          ),
        cwd: z
          .string()
          .optional()
          .describe(
            "Optional working directory (supports ~). Sets process.cwd(), __dirname, and relative require() for the session.",
          ),
        timeout_ms: z
          .number()
          .int()
          .optional()
          .describe("Evaluation timeout in milliseconds (default 30000, max 600000)."),
        max_output_bytes: z
          .number()
          .int()
          .optional()
          .describe("Max bytes returned for result and console output each (default 65536)."),
      }),
    },
    (args, extra) => executeTool("js_eval", args, extractCaller(extra)),
  );

  server.registerTool(
    "js_reset",
    {
      description:
        "Clear and recreate a persistent JS REPL session context. Args: { session_id (required) } (pass '*' to clear all JS sessions).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: withNodeParam({
        session_id: z
          .string()
          .min(1)
          .describe("JS REPL session ID to reset (use '*' to clear all sessions)."),
      }),
    },
    (args, extra) => executeTool("js_reset", args, extractCaller(extra)),
  );

  if (hubEnabled) {
    server.registerTool(
      "read_image",
      {
        description:
          "Read an image file from the target host and return it as a native MCP image content block (supports PNG, JPEG, WebP, GIF, BMP, SVG up to 20 MiB). Works on Node.js, Go/Android agent, and SSH nodes. When HOST_REPL_PUBLIC_URL is configured, the JSON response also includes a short-lived `download_url` for sandboxed clients whose MCP adapter drops image blocks.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: withNodeParam({
          path: z.string().describe("Path to the image file on the target host (supports ~)."),
          mime_type: z
            .string()
            .optional()
            .describe(
              "Optional MIME type override (auto-detected from magic bytes / extension if omitted).",
            ),
        }),
      },
      (args, extra) => executeTool("read_image", args, extractCaller(extra)),
    );
  }

  server.registerTool(
    "host_status",
    {
      description:
        "Return unsandboxed host runtime status (Node version, user, hostname, uptime, inherited shell env, active shell/JS sessions, running background jobs, and configured upstream MCP servers with connection & OAuth status).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: withNodeParam({}),
    },
    (args, extra) => executeTool("host_status", args, extractCaller(extra)),
  );

  return server;
}
