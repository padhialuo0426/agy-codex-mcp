import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { Agents, type ProgressCallback } from "./agents.js";
import { loadSettings, ToolError } from "./settings.js";

const settings = loadSettings();
const agents = new Agents(settings);
const limit = (size: number) => z.string().trim().min(1).max(size);
const agent = z.uuid().describe("Codex agent ID.");
const task = limit(12_000).describe("Task, scope, and expected deliverable for Codex.");
const context = limit(16_000).optional().describe("Focused background context such as file paths, constraints, and observations.");
const readOnly = { readOnlyHint: true, openWorldHint: false };
const localWrite = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

async function result<T extends Record<string, unknown>>(operation: () => T | Promise<T>) {
  try {
    const data = await operation();
    return { structuredContent: data, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
  } catch (error) {
    const code = error instanceof ToolError ? error.code : "bridge_error";
    const text = error instanceof ToolError ? error.message
      : error instanceof Error && error.name === "AbortError" ? "The wait was canceled."
      : "The local bridge failed. Check the workspace and Codex session.";
    if (code === "bridge_error" && error instanceof Error && error.name !== "AbortError") {
      process.stderr.write(`agy-codex-mcp: ${error.name}: ${error.message}\n`);
    }
    return { isError: true, content: [{ type: "text" as const, text: `${code}: ${text}` }] };
  }
}

function makeProgress(
  ctx: { mcpReq: { _meta?: { progressToken?: string | number }; notify: (n: { method: string; params?: Record<string, unknown> }) => Promise<void> } },
  total: number,
): ProgressCallback | undefined {
  const progressToken = ctx.mcpReq._meta?.progressToken;
  if (progressToken === undefined) return undefined;
  return (elapsedSec, activity) => {
    void ctx.mcpReq.notify({
      method: "notifications/progress",
      params: {
        progressToken,
        progress: elapsedSec,
        total,
        message: activity ? `${activity.kind}: ${activity.detail}` : `Running (${elapsedSec}s)`,
      },
    }).catch(() => undefined);
  };
}

function createServer() {
  const server = new McpServer({ name: "agy-codex-mcp", version: "0.5.0" }, {
    instructions: "Delegate coding tasks to local Codex without manual approvals, background shell watchers, or short-interval polling. Call codex_run (waits up to wait_seconds <= 120; returns result and diff when done, or still_running: true with cursor and next_action). For long tasks, keep awaiting reactively in-memory via codex_manage({ action: 'await', agent_id, after_seq, wait_seconds: 60 }) — wakes immediately on report_to_parent, ask_parent, or completion, and returns live activity cleanly on timeout (capped at 120s so MCP calls never hit host 180s deadlines). Use input_patch_file (absolute path) for patch files; input_patch accepts raw Git diff strings only. Worktree results automatically save full untruncated patches to changes.patch_file (or custom output_patch_path via codex_manage(action: 'changes')). Use codex_send to answer ask_parent questions (mode: 'answer' or 'auto'), steer live turns (mode: 'steer' or 'auto'), or follow up. Use codex_manage for await, status, list, changes, interrupt, close, and cleanup. Discover models with codex_models when requested.",
  });

  server.registerTool("codex_run", {
    title: "Run Codex subagent",
    description: "Start a new Codex agent (supply workspace) or continue an existing one (supply agent_id). Waits up to wait_seconds (max 120s) via in-memory MCP events before returning still_running: true and cursor. Ephemeral sessions auto-close after delivery unless keep_session: true is set.",
    inputSchema: z.strictObject({
      agent_id: agent.optional().describe("Existing agent ID to continue instead of spawning a new one."),
      workspace: limit(4_096).optional().describe("Absolute project or work-copy directory. Required when agent_id is omitted."),
      task,
      context,
      mode: z.enum(["read_only", "worktree", "workspace"]).default("read_only").describe("read_only (default), worktree (isolated Git worktree), or workspace (edit directly in workspace)."),
      role: z.enum(["default", "explorer", "reviewer", "worker"]).default("default"),
      network: z.boolean().optional().describe("Override sandbox network access for this agent."),
      model: limit(100).optional().describe("Model ID from codex_models. Omit for Codex default."),
      effort: limit(100).optional().describe("Reasoning effort value from codex_models."),
      base: limit(200).optional().describe("Git revision for worktree mode, defaults to HEAD."),
      input_patch: z.string().min(1).max(120_000).optional().describe("Raw Git diff string (NOT a file path; use input_patch_file for patch files)."),
      input_patch_file: limit(4_096).optional().describe("Absolute path to a local Git patch file to apply when creating a worktree (no 120KB inline limit)."),
      fork_from: agent.optional().describe("Fork context from a settled agent in the same workspace (requires keep_session: true on the source agent)."),
      background: z.boolean().default(false).describe("Return immediately with agent_id and cursor (equivalent to wait_seconds: 0)."),
      keep_session: z.boolean().optional().describe("Keep the Codex thread alive after delivery for multi-turn follow-ups. Defaults to false for new runs."),
      wait_seconds: z.number().int().min(0).max(120).default(90).describe("Seconds to wait synchronously (0 = immediate return, max 120s) before returning still_running: true and cursor for codex_manage(action: 'await'). Does NOT kill running scripts."),
      max_turn_seconds: z.number().int().min(1).max(14_400).optional().describe("Hard execution deadline in seconds for this turn. When exceeded, the turn is interrupted and child scripts are terminated."),
      question_timeout_seconds: z.number().int().min(1).max(3_600).optional().describe("Seconds to wait for an ask_parent answer before expiring (defaults to server setting, 900s)."),
    }),
    annotations: write,
  }, (args, ctx) => result(() => agents.run(args, ctx.mcpReq.signal, makeProgress(ctx, args.wait_seconds))));

  server.registerTool("codex_send", {
    title: "Message or answer Codex subagent",
    description: "Send input to a Codex agent. Use mode='answer' to explicitly answer a pending ask_parent question, mode='steer' to inject mid-turn instructions, mode='followup' on a settled agent, or mode='auto' (default: answers if a question is pending, else steers if running, else starts follow-up).",
    inputSchema: z.strictObject({
      agent_id: agent,
      text: limit(6_000),
      mode: z.enum(["auto", "answer", "steer", "followup"]).default("auto"),
      wait: z.boolean().default(false).describe("Wait for completion after answering or starting a follow-up."),
      wait_seconds: z.number().int().min(0).max(120).default(90).describe("Seconds to wait synchronously when wait is true (max 120s)."),
    }),
    annotations: localWrite,
  }, (args, ctx) => result(() => agents.send(args, ctx.mcpReq.signal, makeProgress(ctx, args.wait_seconds))));

  server.registerTool("codex_manage", {
    title: "Manage Codex subagents",
    description: "Await next report/question/completion via in-memory MCP events (await), inspect one-off status (status), list recent agents (list), read worktree diff/patch_file (changes), interrupt a turn (interrupt), close an agent (close), or purge old persisted threads/worktrees/patches (cleanup).",
    inputSchema: z.strictObject({
      action: z.enum(["await", "status", "list", "changes", "interrupt", "close", "cleanup"]),
      agent_id: agent.optional(),
      after_seq: z.number().int().min(0).default(0).optional().describe("Event cursor from previous codex_run/codex_send/await response for action='await'."),
      wait_seconds: z.number().int().min(0).max(120).default(60).optional().describe("Max seconds to block waiting for events on action='await' (default 60s, max 120s). Returns immediately on report, needs_input, or terminal state."),
      include_reports: z.boolean().default(true).optional().describe("Whether action='await' wakes immediately on interim report_to_parent events."),
      path: limit(2_000).optional().describe("Optional relative path filter for action='changes'."),
      output_patch_path: limit(4_096).optional().describe("Optional absolute file path to write the full untruncated Git patch for action='changes'."),
      limit: z.number().int().min(1).max(50).default(20).optional().describe("Max agents for action='list'."),
    }),
    annotations: localWrite,
  }, (args, ctx) => result(() => agents.manage(args, ctx.mcpReq.signal, args.action === "await" ? makeProgress(ctx, args.wait_seconds ?? 60) : undefined)));

  server.registerTool("codex_models", {
    title: "List available Codex models",
    description: "Read selectable model IDs, default reasoning effort, and supported reasoning effort values from the local Codex account.",
    inputSchema: z.strictObject({ cursor: limit(1_000).optional(), limit: z.number().int().min(1).max(50).default(30) }),
    annotations: { ...readOnly, openWorldHint: true },
  }, ({ cursor, limit }) => result(() => agents.models(cursor, limit)));

  return server;
}

process.stdin.once("end", () => agents.shutdown());
process.once("SIGTERM", () => { agents.shutdown(); setTimeout(() => process.exit(0), 1_200).unref(); });
process.once("SIGINT", () => { agents.shutdown(); setTimeout(() => process.exit(0), 1_200).unref(); });
await serveStdio(createServer);
