# T001 真机 Spike 实证报告（Antigravity 运行时、沙箱边界与会话结构）

> 执行日期：2026-11-28 ・ 宿主环境：Google Antigravity（macOS, Seatbelt 标准沙箱模式 `BypassSandbox: false`）

## 1. 命令沙箱（`run_command`）环境变量实测

在当前 Antigravity 会话沙箱中执行只读变量名枚举 `env | cut -d= -f1 | grep -iE 'agy|antigravity|gemini|fpg'`，实测存在两类关键变量：

1. **宿主原生注入变量**：
   - `ANTIGRAVITY_CONVERSATION_ID`：当前会话真实 UUID（主会话与 Subagent 各自独立，可直接作为 `.fpg/current-task` 的 `session_id` 绑定来源，无需依赖外部猜测）。
   - `ANTIGRAVITY_AGENT`：标识当前运行于 Antigravity Agent 环境（可供 `emit.sh` 在未显式传 `FPG_TOOL` 时自动推断 `tool="antigravity"`）。
   - `ANTIGRAVITY_LS_VERSION`：宿主语言服务版本号（可映射为 `configured_agent_version` / `agent_version` 诊断元数据）。
   - `ANTIGRAVITY_APP_DATA_DIR`：应用数据目录（如 `~/.gemini/antigravity`）。
2. **`~/.zshenv` 遥测环境继承**：
   - 当本机执行过 `--wire-env` 后，非交互 zsh 子进程已自动继承 `FPG_HOME`、`FPG_ACTOR_ROLE`、`FPG_ACTOR_ID`、`FPG_ACTOR_NAME`、`FPG_TELEMETRY_ENDPOINT`。

## 2. 沙箱文件系统与网络边界实测

| 探测目标 | 实测命令 | 结果 | 工程结论 |
|---|---|---|---|
| 写 `$HOME/.fpg-telemetry` | `mkdir -p "$HOME/.fpg-telemetry"` | `Operation not permitted`（`HOME_WRITE=BLOCKED`） | 沙箱内调用 `emit.sh` / `plan-sync.sh` **100% 无法写入默认主队列**，必须实现工作区回退队列 |
| 写 `<workspace>/.fpg/telemetry-queue` | `mkdir -p .fpg/telemetry-queue && touch ...` | `WORKSPACE_FPG_WRITE=ALLOWED` | 工作区 `.fpg/telemetry-queue/` 在沙箱内完全可读写，可作为跨沙箱中转目录 |
| 读 `$HOME/.agents` vs `$HOME/.gemini/config` | `ls -d "$HOME/.agents" "$HOME/.gemini/config"` | `~/.agents` 被沙箱拦截；`~/.gemini/config` 可读 | `--scope user` 应对齐官方 Global Configuration 路径 `~/.gemini/config/skills`；`--scope project` 对齐 `<project>/.agents/skills` |
| Loopback HTTP (`localhost:10000`) | 沙箱内 `curl` / `fetch` 本地端口 | 沙箱默认阻断本地网络访问 | 沙箱内只做本地 `.fpg/telemetry-queue/` 持久化，网络投递交由宿主非沙箱 `Stop` hook 完成 |

## 3. 主会话 vs Subagent `transcript.jsonl` 结构对比

通过读取同工作区真实产生的两份脱敏 `transcript.jsonl`（主会话与 `research` 子 Agent）：

- **主会话首行（`step_index: 0`）**：
  ```json
  {"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"..."}
  ```
- **Subagent 会话首行（`step_index: 0`）**：
  ```json
  {"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","created_at":"..."}
  ```
  且整段 Subagent transcript 不含任何 `"source":"USER_EXPLICIT"` 记录。
- **模型推理步（`PLANNER_RESPONSE`）**：
  ```json
  {"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"...","input_tokens":2049,"cache_read_tokens":19844,"output_tokens":544}
  ```

**工程推论**：
1. 归因标记写入模板应升级为 `"${CODEX_THREAD_ID:-${CODEX_SESSION_ID:-${ANTIGRAVITY_CONVERSATION_ID:-}}}"`，让 Antigravity 主会话写 `.fpg/current-task` 时天然携带自己的 `conversationId`，从根源阻断不同 `conversationId` 的 Subagent 误删或冒领归因。
2. 即使旧模板未写入 `session_id`，Hook 也可通过检查 `transcriptPath` 是否不含 `"source":"USER_EXPLICIT"` 识别 Subagent 会话，禁止其清理或消费未绑定 `session_id` 的活跃标记。

## 4. `.agents/hooks.json` 宿主协议核实

依据内置权威文档 `agy-customizations/docs/hooks.md`：
- 配置文件路径：项目根 `.agents/hooks.json`，顶层键为自定义 hook 名称（如 `"fpg-telemetry"`），支持多命名空间并存合并。
- `SessionStart` 与 `Stop` 为扁平 handler 对象数组（无外层 `matcher/hooks` 包装），handler 执行时的进程当前目录为 `.agents/`，真实工作区路径由 stdin JSON 的 `cwd` 字段提供。
- Stdin 为 camelCase JSON（`hookEventName`、`conversationId`、`transcriptPath`、`modelName`、`cwd`、`executionNum`、`terminationReason`、`continuationActive`）。
- Stdout **必须**输出合法 JSON 对象：`SessionStart` 返回 `{}`，`Stop` 返回 `{"decision":"allow"}`（任意非 `"continue"` 值允许正常结束回合；空输出会导致宿主 JSON 解析失败报错）。
- `.agents/hooks.json` 中的命令应通过读取 `$HOME/.fpg-telemetry/env.sh` 动态解析 `$FPG_HOME`，缺失时直接回退 `printf '{}\n'` / `printf '{"decision":"allow"}\n'`，避免将开发者个人绝对路径硬编码进版本库。
