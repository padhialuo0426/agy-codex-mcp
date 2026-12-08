# Antigravity 的 Codex 子代理 (agy-codex-mcp)

专为 Antigravity（`agy`）与 `/swarm` 打造的极简直连 Codex CLI MCP 桥接服务：仅 **4 个 MCP 工具**、无侧栏 GUI、无外层代理壳（不再需要 `codex-runner` 与 `watch.js`）、基于**纯内存事件多路等待**（`codex_manage(action: "await", agent_ids)`）、支持运行中实时活动观测与双向沟通。

## 架构总览（两层直连）

```
Antigravity 主代理（或 /swarm 成员）
        │  4 个 MCP 工具（stdio）
        ▼
  agy-codex-mcp（单进程内存事件总线 + SQLite 状态 + worktree/补丁管理 + Linux / macOS 进程回收）
        │  JSON-RPC（stdio）
        ▼
  codex app-server（ephemeral 线程、免审批、支持最多 max_parallel 路并行）
```

## 核心工具（仅 4 个）

1. **`codex_run`**：派工并同步等待最多 `wait_seconds`（默认 90 秒，上限 120 秒以避开宿主 180 秒 MCP 超时；`0` 表示立即返回以并行拉起多路任务；支持 `mode: "read_only" | "worktree" | "workspace"`）。支持 `input_patch_file` 直接读取本地 `.patch` 文件，以及 `question_timeout_seconds` 按任务调整提问超时（默认 900 秒）。若长脚本仍在正常执行，返回 `still_running: true`、实时 `activity`、`cursor` 与 `next_action`（不会误杀脚本）；交付后默认自动关闭临时会话与空工作树（多轮续聊可传 `keep_session: true`）。
2. **`codex_send`**：实时双向沟通——支持显式 `mode: "answer"` 回答 `ask_parent` 阻塞提问、`mode: "steer"` 向运行中的 Codex 插入补充指令、`mode: "followup"` 续派，或用默认 `mode: "auto"` 自动分派。
3. **`codex_manage`**：统一管理接口（`action: "await" | "status" | "list" | "changes" | "interrupt" | "close" | "cleanup"`）。其中 `await` 支持传入单个 `agent_id` 或多个 `agent_ids`，基于内存事件毫秒级响应 `report_to_parent`、`ask_parent` 与终态完成（单次阻塞上限 120 秒）；`status` 单次查看当前活动（重复轮询会给出纠偏警告）；`changes` 自动导出完整未截断补丁到 `patch_file`（支持 `output_patch_path` 指定导出路径）并返回 `diff_stat`；`cleanup` 批量删除历史持久化会话、移除残留工作树与补丁文件。
4. **`codex_models`**：查询当前 Codex 账号可用的模型 ID 与推理档位。

## 典型使用方式

- **短任务（< 90 秒）**：主代理直接调用一次 `codex_run`，同步拿回结果与 `changes.patch_file`。
- **多路并行任务（≤ `max_parallel`）**：主代理连续调用 `codex_run(..., wait_seconds: 0)` 拉起多路 Codex，再用一次 `codex_manage({ action: "await", agent_ids: [...], after_seq, wait_seconds: 90 })` 统一等待任意一路完成/提问/汇报，按返回的 `active_agent_ids` 接力收尾。
- **超长构建（10~60+ 分钟，如 Vivado/全量仿真）**：当 `await` 超时且 `summary` 显示处于长耗时命令时，主代理调用 Antigravity 原生 `schedule(DurationSeconds: 180..300)` **0 Token 休眠**，到点再调 `codex_manage(action: "await")` 验收，全程无需额外代理或手动 `kill`。
- **`/swarm` 接入**：在 `/swarm` 会话中，成员可在自己的 `workspace: "share"` 副本里直接调 `codex_run` + `codex_manage(action: "await")`。

## 会话不堆积与进程树回收

- **不污染 ChatGPT Desktop 历史**：默认 `persist_threads: false`，所有子代理线程均以 `ephemeral: true` 启动，交付后（`keep_session` 默认 `false`）自动 `thread/unsubscribe` 并释放空工作树（保留有实际改动的 worktree 供主代理验收）。
- **区分等待窗口与硬超时，绝不误杀长脚本**：`wait_seconds` 只是同步等待窗口；仅当到达硬上限 `max_turn_seconds`（最高 14400 秒）、显式 `interrupt`/`close`、`turn/completed`、Codex 异常断开或桥接退出时，才根据环境标签（`AGY_CODEX_AGENT_ID` / `AGY_CODEX_BRIDGE_PID`）与父子进程关系执行 `SIGTERM` → `SIGKILL`。Linux 使用 `/proc`，macOS 通过本机进程接口读取进程信息。

## 沙箱与免审批策略

- 固定传入 `approvalPolicy: "never"`，默认完整继承环境变量（`shell_environment_policy.inherit="all"`）与开启联网（`sandbox_network: true`）。
- `workspace_roots` 默认为空 `[]`，允许任意已存在绝对路径（直接兼容 `/swarm` 的 `share` / `branch` 临时副本）。
- `sandbox_mode` 可选 `"workspace-write"` 或 `"danger-full-access"`（`read_only` 任务仍保持只读沙箱）。

## 配套 Skill

仓库内置 [skills/codex-subagent/SKILL.md](skills/codex-subagent/SKILL.md)，可复制到 `~/.gemini/config/skills/codex-subagent/SKILL.md`。

## 安装与验证

macOS 需要 Xcode Command Line Tools 提供的 Clang。`pnpm build` 会同时编译本机进程回收辅助程序。

1. 在项目目录运行 `pnpm install --frozen-lockfile && pnpm build`。
2. 复制 `desktop.example.json` 为 `desktop.json` 并修改 `state_dir` 等本机路径。
3. 运行 `node scripts/cc-switch.mjs --open` 导入 Antigravity MCP 配置，或将 `node dist/server.js --config /path/to/desktop.json` 写入 `mcp_config.json`。
4. 本地验证：`pnpm test`（使用模拟 Codex App Server）。
