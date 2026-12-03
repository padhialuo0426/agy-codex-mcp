---
name: codex-subagent
description: >-
  Delegate coding, review, or repository tasks to local Codex via the 4 agy-codex-mcp
  tools (`codex_run`, `codex_send`, `codex_manage`, `codex_models`), watch long
  tasks via pure in-memory MCP `codex_manage(action: "await")` (keeping the Antigravity
  Subagents sidebar live without watch.js or background shells), communicate bidirectionally
  in real time (`turn/steer` + `ask_parent` + `report_to_parent`), or bridge Codex
  into an active `/swarm` session.
---

# Codex Subagent Delegation (`agy-codex-mcp`)

Use this skill when delegating tasks to local Codex (`agy-codex-mcp`) or bridging Codex into Antigravity's native subagents and `/swarm`.

## Available MCP Tools (4 Total — Pure In-Memory Events)

- `codex_run`: Start a new Codex agent (`workspace` + `task`) or continue a kept session (`agent_id` + `task`).
  - `mode`: `"read_only"` (default), `"worktree"` (isolated Git worktree + auto diff & `patch_file` on finish), or `"workspace"` (direct edit inside `workspace`).
  - `input_patch_file`: Preferred way to pass a local `.patch` file when creating a worktree (absolute path, no 120KB inline limit). Use `input_patch` only for a raw Git diff string (NOT a file path).
  - `wait_seconds`: Synchronous wait window (`0`–`120`s, default `90`, capped at `120`s to stay well under the host's `180`s MCP deadline). If a healthy task takes longer, returns `still_running: true`, live `activity`, `cursor`, and `next_action` **without killing the script**.
  - `max_turn_seconds`: Optional hard execution ceiling (up to `14400`s) for long builds/simulations. Exceeding `max_turn_seconds` (or calling `interrupt` / `close`) terminates the turn and reaps all child scripts.
  - `question_timeout_seconds`: Optional deadline (default `900`s) for `ask_parent` answers before Codex resumes with a clarification-timeout error.
  - `keep_session`: `false` by default — threads run `ephemeral: true` and auto-close after delivering results (preventing history pile-up in ChatGPT Desktop). Pass `keep_session: true` only for multi-turn follow-ups or `fork_from`.
- `codex_send`: Real-time communication with Codex:
  - `mode: "answer"`: Explicitly answers a pending `ask_parent` question (`requires_parent_answer: true`).
  - `mode: "steer"` (or `"auto"` while running): injects new constraints/instructions directly into an active Codex turn (`turn/steer`). `auto` answers if a question is pending, otherwise steers if running, otherwise starts a follow-up.
  - `wait: true` blocks up to `wait_seconds` (max `120`s) after answering or following up.
- `codex_manage`: `action: "await" | "status" | "list" | "changes" | "interrupt" | "close" | "cleanup"`.
  - Use `await` (`agent_id`, `after_seq: cursor`, `wait_seconds: 60`) to wait reactively on **in-memory MCP events**: wakes immediately (`<1`ms) on `report_to_parent`, `ask_parent`, or completion, and returns live `activity` cleanly on timeout (capped at `120`s) with zero shell processes or cross-sandbox filesystem dependencies.
  - Use `status` only for one-off inspection (repeated polling emits a `polling_warning`).
  - Use `changes` (`output_patch_path` optional) to export the full untruncated `patch_file` and `diff_stat` from a worktree without running shell `git diff`.
  - Use `cleanup` to delete old persisted Codex threads, remove leftover worktrees, and clear stream/patch files.
- `codex_models`: List available Codex models and supported reasoning `efforts`.

## Pattern 1: Short Task (1 Tool Call)

For quick analysis, reviews, or small edits, call `codex_run` directly (`wait_seconds: 90`):

- Read-only review: `codex_run({ workspace, mode: "read_only", role: "reviewer", task })`
- Isolated edit: `codex_run({ workspace, mode: "worktree", role: "worker", task })` (check `changes.patch_file` for the full untruncated diff path).
- If it returns `status: "needs_input"`, answer via `codex_send({ agent_id, text, mode: "answer", wait: true })`.

## Pattern 2: Long Task + Visible Subagents Sidebar + Bidirectional Communication (Pure MCP — Zero Background Shells, Zero Manual `kill`)

NEVER spawn background shell watchers (`watch.js` / `sleep`), NEVER use `schedule`, and NEVER poll `codex_manage(status)` in a loop! Keep `codex-runner` lightweight with `EnableMCPTools: true` and `EnableWriteTools: false` so it uses pure in-memory `codex_manage(action: "await")` calls while updating `update_focus` in the Antigravity Subagents sidebar:

1. Define a pure-MCP proxy subagent once per conversation (`EnableWriteTools: false` prevents shell/watch hangs and file edits):
   - `define_subagent({ Name: "codex-runner", EnableMCPTools: true, EnableWriteTools: false, Description: "Runs a Codex task via agy-codex-mcp, awaits events via in-memory codex_manage(action: 'await'), keeps sidebar focus updated, and relays bidirectional messages in real time.", SystemPrompt: "1. Start the task with mcp:agy-codex-mcp:codex_run(..., wait_seconds: 60) (never pass wait_seconds > 120; use input_patch_file for patch files) and immediately call update_focus with the task role. 2. While still_running is true or wakeup_reason is timeout or report: (a) update_focus with the latest report milestone or live activity detail; (b) on report, output one concise progress line; (c) call mcp:agy-codex-mcp:codex_manage({ action: 'await', agent_id, after_seq: cursor, wait_seconds: 60 }). 3. Branch on needs_input or terminal status: (a) needs_input: NEVER answer on your own — forward any reports plus exact question.text to parent via send_message and wait for reply, then call mcp:agy-codex-mcp:codex_send({ agent_id, text, mode: 'answer', wait: false }) and resume codex_manage(action: 'await', ...); (b) completed/failed/interrupted/closed: ensure any worktree diff is exported via changes.patch_file or codex_manage({ action: 'changes', agent_id, output_patch_path }), report final verified result, reports, and patch_file to parent via send_message, call update_focus('Completed task'), and finish cleanly. 4. If parent sends mid-turn guidance while running, immediately call codex_send({ agent_id, text, mode: 'auto', wait: false }) and continue awaiting. 5. HARD PROHIBITIONS: NEVER call schedule, NEVER poll codex_manage(status), and NEVER pass wait_seconds > 120." })`
2. Launch it with `Model: "flash"` (batch at most `max_parallel`, default `4`, concurrent Codex runs at once so siblings do not hit `concurrency_limit`):
   - `invoke_subagent({ TypeName: "codex-runner", Model: "flash", Role: "Codex Task Runner", Prompt: "..." })`
3. **No manual `kill` required**: because `codex-runner` runs zero background shell processes, once it delivers the final `send_message`, it transitions cleanly to `idle` (0 tokens). Do NOT call `manage_subagents(kill / kill_all)` just to dispose of finished `idle` runners.
4. Mid-turn steering: call `send_message(Recipient: <subagentId>, Message: "...")` anytime; `codex-runner` injects it into the active Codex turn via `codex_send` on the next await boundary (`<= 60`s).

## Pattern 3: Bridging Codex into `/swarm`

In an active `/swarm` session (only when `/swarm` is already active or explicitly requested by the user):

1. Spawn a Swarm proxy worker on a shared work copy (`workspace: "share"` for writers, default `inherit` for reviewers):
   - `swarm({ action: "add", name: "codex-worker", model: "flash", workspace: "share", brief: "You are a Codex proxy worker. Run pwd once to get your assigned working copy path, then start the task via codex_run(workspace: <pwd>, mode: 'workspace', role: 'worker', task: ..., wait_seconds: 60). While still_running or wakeup_reason is 'timeout'/'report': post reports to the board and keep waiting via codex_manage({ action: 'await', agent_id, after_seq: cursor, wait_seconds: 60 }). NEVER run watch.js, schedule, sleep, or status polling. On 'needs_input', NEVER answer yourself — post the exact question on the Swarm board to @coordinator, relay the reply via codex_send({ agent_id, text, mode: 'answer', wait: false }), and resume codex_manage(action: 'await', ...). On parent/@coordinator mid-turn guidance, call codex_send({ agent_id, text, mode: 'auto', wait: false }). On completion, verify git diff/status and post the verified result on the board." })`
2. The proxy worker runs Codex directly inside its isolated Swarm working copy (`mode: "workspace"`), keeps the Swarm board updated in real time, and lets the coordinator review/merge its branch cleanly.
