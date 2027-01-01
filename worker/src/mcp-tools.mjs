import { extractOutputFromMcpResult, summarizeAuditOutput } from "../../src/infra/audit-summary.ts";

export const SERVER_INFO = {
  name: "gemini-host-repl-bridge-worker",
  version: "1.0.0",
};

const BASE_TOOLS = [
  {
    name: "shell_exec",
    description:
      "Execute an unsandboxed shell command directly on the target host machine. Args: { node?, command (required), cwd?, env?, session_id?, timeout_ms?, shell?, login?, max_output_bytes? }. Prefer passing cwd (or a unique session_id to persist cwd/env across calls) instead of prefixing commands with cd.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command or multi-line script to execute." },
        cwd: { type: "string", description: "Optional working directory (supports ~)." },
        env: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional environment variables to merge into the command environment.",
        },
        session_id: {
          type: "string",
          minLength: 1,
          description: "Optional identifiable session ID (unique to this task or agent) to persist cwd and env across calls. Omit for a stateless command.",
        },
        timeout_ms: { type: "integer", description: "Execution timeout in milliseconds (default 30000, max 600000)." },
        shell: { type: "string", description: "Optional shell binary path." },
        login: { type: "boolean", description: "Whether to run as a login shell (-lc)." },
        max_output_bytes: { type: "integer", description: "Max bytes captured for stdout and stderr each (default 65536)." },
      },
      required: ["command"],
    },
  },
  {
    name: "shell_session_reset",
    description: "Reset a stateful shell session's saved working directory and environment variables. Args: { node?, session_id (required) }.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", minLength: 1, description: "Session ID to reset (use '*' to clear all sessions)." },
      },
      required: ["session_id"],
    },
  },
  {
    name: "shell_bg_start",
    description: "Start a long-running background shell process on the target host and return its job_id and pid.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command to run in the background." },
        cwd: { type: "string", description: "Optional working directory." },
        env: { type: "object", additionalProperties: { type: "string" }, description: "Optional extra environment variables." },
        session_id: { type: "string", description: "Optional shell session_id whose cwd/env should be inherited." },
        shell: { type: "string", description: "Optional shell binary path." },
        login: { type: "boolean", description: "Run as login shell (-lc)." },
      },
      required: ["command"],
    },
  },
  {
    name: "shell_bg_status",
    description: "Inspect status and recent stdout/stderr of a background shell job, or list all tracked jobs when job_id is omitted.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Background job ID returned by shell_bg_start. Omit to list all jobs." },
        tail_bytes: { type: "integer", description: "Max trailing bytes of stdout/stderr to return (default 16384)." },
      },
    },
  },
  {
    name: "shell_bg_kill",
    description: "Terminate a background shell job and its process group.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Background job ID to terminate." },
        signal: { type: "string", enum: ["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP"], description: "Signal to send (default SIGTERM)." },
      },
      required: ["job_id"],
    },
  },
  {
    name: "js_eval",
    description:
      "Evaluate JavaScript in a persistent Node.js REPL session (vm.Context) on the target host with full Node built-ins, top-level await, and console capture.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "JavaScript code to evaluate." },
        session_id: {
          type: "string",
          minLength: 1,
          description: "Required identifiable REPL session ID (unique to this task or agent). Agents using the same session_id share the same VM context.",
        },
        cwd: { type: "string", description: "Optional working directory (supports ~)." },
        timeout_ms: { type: "integer", description: "Evaluation timeout in milliseconds (default 30000, max 600000)." },
        max_output_bytes: { type: "integer", description: "Max bytes returned for result and console output each (default 65536)." },
      },
      required: ["code", "session_id"],
    },
  },
  {
    name: "js_reset",
    description: "Clear and recreate a persistent JS REPL session context on the target host. Args: { node?, session_id (required) }.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", minLength: 1, description: "JS REPL session ID to reset (use '*' to clear all sessions)." },
      },
      required: ["session_id"],
    },
  },
  {
    name: "read_image",
    description:
      "Read an image file from the target host and return it as a native MCP image content block (supports PNG, JPEG, WebP, GIF, BMP, SVG up to 20 MiB). Works on Node.js, Go/Android agent, and SSH nodes.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the image file on the target host (supports ~)." },
        mime_type: {
          type: "string",
          description: "Optional MIME type override (auto-detected from magic bytes / extension if omitted).",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "host_status",
    description: "Return target host runtime status (Node version, user, hostname, uptime, active shell/JS sessions, running background jobs).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {} },
  },
];

const LIST_NODES_TOOL = {
  name: "list_nodes",
  description:
    "List all configured host nodes (reverse-tunnel WebSocket agents and direct HTTP nodes) with their online status, platform, hostname, tags, and supported capabilities.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { type: "object", properties: {} },
};

function withNodeParam(tool) {
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        node: {
          type: "string",
          description:
            "Target node ID to execute on (call list_nodes to inspect available nodes and status; omit to use the hub default node).",
        },
        ...(tool.inputSchema?.properties || {}),
      },
    },
  };
}

export const HUB_TOOLS = [LIST_NODES_TOOL, ...BASE_TOOLS.map(withNodeParam)];

export function summarizeForAudit(name, args) {
  if (!args || typeof args !== "object") return {};
  if (name === "shell_exec" || name === "shell_bg_start") {
    return {
      command: String(args.command || "").slice(0, 300),
      cwd: args.cwd || null,
      session_id: args.session_id || null,
    };
  }
  if (name === "js_eval") {
    return {
      code: String(args.code || "").slice(0, 300),
      session_id: args.session_id || null,
      cwd: args.cwd || null,
    };
  }
  return args;
}

function callerAuditFields(caller) {
  if (!caller || typeof caller !== "object") return {};
  const out = {};
  if (caller.auth_type) out.auth_type = caller.auth_type;
  if (caller.client_id) out.client_id = caller.client_id;
  if (caller.client_name) out.client_name = caller.client_name;
  if (caller.alias) out.client_alias = caller.alias;
  return out;
}

export async function handleMcpMessage(msg, { listNodes, dispatchToNode, writeAudit, caller = null }) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
    };
  }

  const { id, method, params } = msg;
  if (id === undefined || id === null) {
    return null;
  }

  try {
    if (method === "initialize") {
      const protocolVersion = params?.protocolVersion || "2024-11-05";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: HUB_TOOLS } };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const args = params?.arguments || {};
      const startedAt = Date.now();

      if (toolName === "list_nodes") {
        const payload = listNodes();
        const out = summarizeAuditOutput(toolName, payload, true);
        writeAudit?.({
          tool: toolName,
          ok: true,
          duration_ms: Date.now() - startedAt,
          ...(out ? { out } : {}),
          ...callerAuditFields(caller),
        });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: false,
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          },
        };
      }

      const validTool = BASE_TOOLS.some((t) => t.name === toolName);
      if (!validTool) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: `Unknown tool: ${toolName}` }) }],
          },
        };
      }

      const { node: requestedNode, ...forwardArgs } = args || {};
      try {
        const { nodeId, mcpResult } = await dispatchToNode(requestedNode, toolName, forwardArgs);
        const out = extractOutputFromMcpResult(toolName, mcpResult);
        writeAudit?.({
          tool: toolName,
          node: nodeId,
          args: summarizeForAudit(toolName, forwardArgs),
          ok: !mcpResult?.isError,
          duration_ms: Date.now() - startedAt,
          ...(out ? { out } : {}),
          ...callerAuditFields(caller),
        });
        return { jsonrpc: "2.0", id, result: mcpResult };
      } catch (err) {
        const errMsg = String(err?.message || err);
        writeAudit?.({
          tool: toolName,
          node: requestedNode || listNodes().default_node || null,
          args: summarizeForAudit(toolName, forwardArgs),
          ok: false,
          error: errMsg,
          duration_ms: Date.now() - startedAt,
          ...callerAuditFields(caller),
        });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({ ok: false, node: requestedNode || null, error: errMsg }, null, 2),
              },
            ],
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: String(err?.message || err) },
    };
  }
}
