---
name: codex-subagent
description: >-
  Delegate coding, review, or repository tasks directly to local Codex via the 4
  agy-codex-mcp tools (`codex_run`, `codex_send`, `codex_manage`, `codex_models`)
  with zero proxy subagent wrappers, zero sidebar overhead, and single-call
  multi-agent `codex_manage(action: "await", agent_ids)` event waiting plus
  optional `/swarm` integration.
---

# Direct Codex Delegation (`agy-codex-mcp`)

Use this skill when delegating coding, review, or repository tasks to local Codex (`agy-codex-mcp`). Call the 4 MCP tools **directly** — do NOT wrap Codex in `define_subagent` / `invoke_subagent` proxy runners or spawn `watch.js` background shells.

## Available MCP Tools (4 Total — Direct Pure MCP)

- `codex_run`: Start a new Codex agent (`workspace` + `task`) or continue a kept session (`agent_id` + `task`).
  - `mode`: `"read_only"` (default), `"worktree"` (isolated Git worktree + auto diff & `patch_file` on finish), or `"workspace"` (direct edit inside `workspace`).
  - `input_patch_file`: Preferred way to pass a local `.patch` file when creating a worktree (absolute path, no 120KB inline limit). Use `input_patch` only for a raw Git diff string (NOT a file path).
  - `wait_seconds`: Synchronous wait window (`0`–`120`s, default `90`, capped at `120`s to stay well under the host's `180`s MCP deadline). Pass `wait_seconds: 0` when launching parallel tasks. If a healthy script takes longer, returns `still_running: true`, live `activity`, `cursor`, and `next_action` **without killing the script**.
  - `max_turn_seconds`: Optional hard execution ceiling (up to `14400`s) for long builds/simulations. Exceeding `max_turn_seconds` (or calling `interrupt` / `close`) terminates the turn and reaps all child scripts.
  - `question_timeout_seconds`: Optional deadline (default `900`s) for `ask_parent` answers before Codex resumes with a clarification-timeout error.
  - `keep_session`: `false` by default — threads run `ephemeral: true` and auto-close after delivering results (preventing history pile-up in ChatGPT Desktop). Pass `keep_session: true` only for multi-turn follow-ups or `fork_from`.
- `codex_send`: Real-time communication with Codex:
  - `mode: "answer"`: Explicitly answers a pending `ask_parent` question (`requires_parent_answer: true`).
  - `mode: "steer"` (or `"auto"` while running): injects new constraints/instructions directly into an active Codex turn (`turn/steer`). `auto` answers if a question is pending, otherwise steers if running, otherwise starts a follow-up.
  - `wait: true` blocks up to `wait_seconds` (max `120`s) after answering or following up.
- `codex_manage`: `action: "await" | "status" | "list" | "changes" | "interrupt" | "close" | "cleanup"`.
  - Use `await` (`agent_id` or `agent_ids`, `after_seq: cursor`, `wait_seconds: 90`) to wait reactively on **in-memory MCP events** across 1 or multiple Codex tasks in a single call: wakes immediately (`<1`ms) on `report_to_parent`, `ask_parent`, or completion, and returns live `activity` / `summary` cleanly on timeout (capped at `120`s).
  - Use `status` only for one-off inspection (repeated polling emits a `polling_warning`).
  - Use `changes` (`output_patch_path` optional) to export the full untruncated `patch_file` and `diff_stat` from a worktree without running shell `git diff`.
  - Use `cleanup` to delete old persisted Codex threads, remove leftover worktrees, and clear patch files.
- `codex_models`: List available Codex models and supported reasoning `efforts`.

## Pattern 1: Short Task (1 Direct Tool Call)

For quick analysis, reviews, or small edits, call `codex_run` directly (`wait_seconds: 90`):

- Read-only review: `codex_run({ workspace, mode: "read_only", role: "reviewer", task })`
- Isolated edit: `codex_run({ workspace, mode: "worktree", role: "worker", task })` (check `changes.patch_file` for the full untruncated diff path).
- If it returns `status: "needs_input"`, answer directly via `codex_send({ agent_id, text, mode: "answer", wait: true })`.

## Pattern 2: Parallel & Long-Running Tasks (Direct Multi-Agent `await` + Zero-Token `schedule` for Long Builds)

Do NOT create `codex-runner` proxy subagents via `invoke_subagent`, do NOT run shell `watch.js`/`sleep`, and do NOT poll `codex_manage(status)` in a loop:

1. **Launch (up to `max_parallel`, default `8` at a time)**: call `codex_run(..., wait_seconds: 0)` for each parallel Codex task and collect `[id1, id2, ...]` plus the earliest returned `cursor`.
2. **Await all active tasks in ONE call**:
   - `codex_manage({ action: "await", agent_ids: [id1, id2, ...], after_seq: cursor, wait_seconds: 90 })`
   - Wakes immediately when ANY agent emits `completed`/`failed`/`interrupted`, `needs_input`, or `report`, returning `events`, `active_agent_ids`, and `summary`.
3. **Handle wakeups cleanly**:
   - `needs_input`: ask the user if needed, reply via `codex_send({ agent_id, text, mode: "answer", wait: false })`, then continue awaiting `active_agent_ids`.
   - `completed` / `failed` / `interrupted`: process `event.result` and `event.changes.patch_file` (or call `codex_manage({ action: "changes", agent_id, output_patch_path })`), and continue awaiting any remaining `active_agent_ids` (or launch the next batch if you have > 8 tasks).
   - Mid-run adjustments: call `codex_send({ agent_id, text, mode: "steer", wait: false })` anytime.
4. **Long builds (10–60+ min, e.g. Vivado synthesis or full test suites)**:
   - If `await` returns `wakeup_reason: "timeout"` and `summary` shows a long-running command, use Antigravity's native `schedule(DurationSeconds: 180..300, Prompt: "Check remaining Codex agents ...")` and end your turn to sleep at **0 tokens**, then call `codex_manage({ action: "await", agent_ids: active_agent_ids, after_seq: cursor, wait_seconds: 60 })` when the timer fires.
5. **Zero manual cleanup**: ephemeral Codex threads auto-close on delivery (`keep_session: false`) and there are no wrapper subagents to `kill`.

## Pattern 3: Bridging Codex into `/swarm`

In an active `/swarm` session (only when `/swarm` is already active or explicitly requested by the user):

1. Spawn a Swarm worker on a shared work copy (`workspace: "share"` for writers, default `inherit` for reviewers):
   - `swarm({ action: "add", name: "codex-worker", model: "flash", workspace: "share", brief: "Run pwd once to get your assigned working copy path, then run Codex via codex_run(workspace: <pwd>, mode: 'workspace', role: 'worker', task: ..., wait_seconds: 90). If still_running, keep waiting via codex_manage({ action: 'await', agent_id, after_seq: cursor, wait_seconds: 90 }) (or schedule(180..300) during 10+ min builds). On 'needs_input', post the exact question to @coordinator and relay the reply via codex_send({ agent_id, text, mode: 'answer', wait: false }). On @coordinator guidance, call codex_send({ agent_id, text, mode: 'auto', wait: false }). On completion, verify git diff/status and post the verified result on the board." })`
2. The worker executes Codex inside its isolated Swarm working copy (`mode: "workspace"`) and posts verified results to the board.
