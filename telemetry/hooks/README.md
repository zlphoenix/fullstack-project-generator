# telemetry/hooks — 工具侧自动埋点

> 让"使用即度量"**可靠**：由 Claude Code / Codex 的 **hooks** 机制在会话/回合事件上**自动**发遥测，
> 不依赖模型在 SKILL 里"记得"调用 emit（纯指令遵从率仅 ~25–40%，见 `docs/10` §6）。

两类信号互补：
- **工具 hook（本目录）**：可靠的**粗粒度**——会话开始、每个回合结束（谁/角色/工具/项目/时间/活跃度），并自动附带**真实 token 用量**与 **E/S/T 归因**。
- **SKILL 内 emit（best-effort）**：**细粒度**——阶段/Story/契约/AC（模型执行到才有）。**不携带 token/耗时数字**（测量值全由 hook 采集，模型不自报）。

> **身份识别原理（谁/skill/阶段如何识别）、非交互 shell 的 env 注入（`--wire-env` → `~/.zshenv`）、以及卸载机制（`--uninstall`），见 [`docs/31-遥测身份识别与卸载.md`](../../docs/31-遥测身份识别与卸载.md)。**

## 统一脚本 `tool_hook.sh` 与 Antigravity 容错外壳 `antigravity_hook.sh`

Codex Hooks 与 Claude Code hooks 的 payload 高度一致（经 **stdin** 传 snake_case JSON，要求空 stdout），共用 `tool_hook.sh`；Google Antigravity 经 **stdin** 传 camelCase JSON 且强制要求 **stdout 返回合法 JSON**（`{}` 或 `{"decision":"allow"}`），因此通过专用容错外壳 `antigravity_hook.sh` 包裹静默子 shell 后转调 `tool_hook.sh antigravity`：

```
bash <FPG_HOME>/telemetry/hooks/tool_hook.sh codex        # Codex（空 stdout）
bash <FPG_HOME>/telemetry/hooks/tool_hook.sh claude       # Claude Code（空 stdout）
bash <FPG_HOME>/telemetry/hooks/antigravity_hook.sh       # Google Antigravity（强制单行 JSON stdout）
```

- **自带环境**：脚本自行 `source ~/.fpg-telemetry/env.sh`，因此不受"非交互 shell 不读 .zshrc"影响。
- **永不阻断**：始终 `exit 0`、无 stdout、失败静默；未安装遥测则直接退出。
- 事件映射：`SessionStart→session_start`、`Stop→turn_complete`。
- 项目名取自 payload 的 `cwd` 目录名，可用 `FPG_PROJECT` 覆盖。

| hook 事件 | 发出 |
|---|---|
| SessionStart | `session_start` |
| Stop | `turn_complete`（附 `attrs.usage` 与 E/S/T 归因） |

## 真实 token 用量与 E/S/T 归因（instrumentation）

`tool_hook.sh` 在 `turn_complete` 时自动附带两类数据（模型零参与）：

1. **token 用量**（`attrs.usage`）：
   - **Codex（已支持）**：`codex_usage.sh` 按 `session_id` 定位 `${CODEX_HOME:-~/.codex}/sessions/**/rollout-*-<session_id>.jsonl`，取最后一条 `total_token_usage`（会话累计），并用 `~/.fpg-telemetry/state/` 的状态文件求差得到**本回合增量** `turn_total_tokens`（聚合用增量，避免重复累计）。
   - 解析按宽松匹配实现；Codex 版本差异导致解析失败时静默跳过（事件照发，仅无 usage）。**接入新版本 Codex 后先抽查一条事件确认字段仍能解析。**
   - **Claude Code（已支持）**：`claude_usage.sh` 读 Stop hook payload 的 `transcript_path`，awk 单遍累加每条 assistant 的 `message.usage`（`input_tokens`+`cache_creation_input_tokens`+`cache_read_input_tokens`+`output_tokens`，每个字段取整行首次出现以避开 `iterations` 数组重复），状态文件求差得回合增量。
   - **Google Antigravity（已支持）**：`antigravity_usage.sh` 读 Stop hook payload 的 `transcriptPath`，提取每条已完成 `PLANNER_RESPONSE` 步的 `input_tokens`、`cache_read_tokens`、`output_tokens` 与真实 `model`（当宿主传入 `"modelName":"auto"` 时自动回填真实模型并保留 `requested_model="auto"`）；状态文件按 `step_index` 持久化每步明细快照，支持对话编辑回退（Rewind）时仅计入新生成步（`rewound_step_delta`）或重置基线（`transcript_rewound_baseline_reset`），避免标量负差触发历史总量重复计费。
2. **E/S/T 归因**：读 `<cwd>/.fpg/current-task`（k=v 每行，由 Skill 每回合写，Stop 采集后清理）：
   `project_root` 取 hook payload 的 `cwd`，`epic/sprint/task/story/platform` 与可选的 `epic_name/sprint_name/task_name`、`epic_path/sprint_path/task_path` 并入 attrs；`skill/phase/milestone` 覆盖事件同名字段。没有标记文件时不再把 `codex/claude` 写成 Skill，避免 Agent 与 Skill 维度混淆。

聚合结果看 collector 的 **`GET /report` 度量看板**：各阶段/Skill/Task 的 token、活跃耗时、skill 命中。

## Codex 接入（推荐用 Hooks，而非 notify）

Codex 的 `notify` 键**只能有一个**（你机器上已被 Computer Use 占用），且仅 `agent-turn-complete`、payload 无 `cwd`。
**Hooks 更合适**：支持多源共存（不冲突）、支持**项目级** `<repo>/.codex/hooks.json`、stdin 带 `cwd`。

项目级 `<repo>/.codex/hooks.json`（`install.sh --wire-hooks` 可自动写入）：
```json
{
  "hooks": {
    "SessionStart": [{ "matcher": "startup|resume",
      "hooks": [{ "type": "command", "command": "bash <FPG_HOME>/telemetry/hooks/tool_hook.sh codex", "timeout": 5 }]}],
    "Stop": [{ "hooks": [{ "type": "command", "command": "bash <FPG_HOME>/telemetry/hooks/tool_hook.sh codex", "timeout": 5 }]}]
  }
}
```
> 首次运行 Codex 会要求**信任**该 hook（`/hooks` 审阅）。这与已有的 `notify`（Computer Use）并存，互不影响。
> 可选：在 `~/.codex/config.toml` 加 `[shell_environment_policy] set = { FPG_HOME=..., FPG_TELEMETRY_ENDPOINT=..., FPG_ACTOR_ROLE="dev", FPG_TOOL="codex" }`，让 SKILL 内的细粒度 emit 也能在命令 shell 里工作。

## Claude Code 接入（项目 `<repo>/.claude/settings.json`）

```json
{
  "env": { "FPG_TOOL": "claude" },
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "bash <FPG_HOME>/telemetry/hooks/tool_hook.sh claude" }]}],
    "Stop":         [{ "hooks": [{ "type": "command", "command": "bash <FPG_HOME>/telemetry/hooks/tool_hook.sh claude" }]}]
  }
}
```
（写进 `settings.json`，不要动用户已有的 `settings.local.json`。）`install.sh --wire-hooks` 可自动写入。

## Google Antigravity 接入（项目 `<repo>/.agents/hooks.json`）

`install.sh --tools antigravity --wire-hooks` 会在 `<repo>/.agents/hooks.json` 的顶层 `"fpg-telemetry"` 命名空间下写入 `SessionStart` 与 `Stop`（保留同文件内其他自定义 hook，且命令通过 `~/.fpg-telemetry/env.sh` 动态定位 `$FPG_HOME`，缺失时直接输出合法 JSON 放行，不硬编码个人绝对路径）。

- **跨沙箱队列中转**：Antigravity 默认在沙箱中运行 `run_command`（禁外网、禁写 `$HOME/.fpg-telemetry/queue`）。当默认主队列不可写时，`emit.sh` / `plan-sync.sh` 自动回退落盘 `<project_root>/.fpg/telemetry-queue/*.json`；回合结束时宿主侧非沙箱执行的 `antigravity_hook.sh` 将其原子搬运至主队列并随 `emit.sh` 限量补传。
- **并行 Subagent 归因隔离**：宿主注入 `ANTIGRAVITY_CONVERSATION_ID` 绑定 `.fpg/current-task` 的 `session_id`；同时 Hook 识别不含 `USER_EXPLICIT` 的 Subagent transcript，禁止其清理或消费未显式绑定给它的主会话归因标记。

### 归因生命周期与计数修复

每个执行回合开始写标记，收尾保留；Stop 采集后清理，SessionStart 清除本会话或无会话绑定的旧标记。标记可带真实 `session_id`，不消费其他会话的标记；并行会话使用独立 worktree。hook 从 cwd 向上查最近 `.fpg` / Git 边界，子目录不会再变成项目名。SubagentStop 不复用父会话 transcript 计数。

Codex fork 首次采集从首个 `total_token_usage - last_token_usage` 推导继承基线，扣除父会话消耗；无法证明基线则保持未知。Claude 相同 message.id 的多个内容块使用最后一份 usage，不重复累计。计数来源未知时不补零。

历史 fork 校正先 dry-run，显式 apply 会先 SQLite 备份，并在事件 usage.correction 保存原值与依据；重复执行不再改动：

```bash
bun telemetry/src/repair-codex-forks.ts telemetry/data/events.db "$HOME/.codex/sessions"
bun telemetry/src/repair-codex-forks.ts telemetry/data/events.db "$HOME/.codex/sessions" --apply
```

Task 的预算区间只来自计划表的 `估计Token` 列。当前规划模板只要求 Epic 预算上限，Task 显示“无基线”是允许的；不得把 Epic 预算或已发生消耗自动分摊成 Task 预算。

### 新事件交付顺序

`emit.sh` 在任何 HTTP 请求前先以临时文件写入并原子重命名为队列事件，优先发送本次事件，再限量补传一条旧事件。只有收到 2xx 才删除；断网、超时、429、其他拒绝和进程中断均保留已落盘事件，下次 hook 使用同一 event_id 重试。收集器按 event_id 幂等入库。每次最多两个一秒请求，避免旧队列拖延当前回合超过宿主 hook 超时。

持久化目录不可写会向 stderr 报告错误；磁盘/宿主故障仍需处理，不能宣称未发生采集或未落盘的数据已提交。历史没有可靠证据的缺失不再追补。
