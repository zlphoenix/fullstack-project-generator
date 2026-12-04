# E004 Google Antigravity 支持

> 本 Epic 目标：将 **Google Antigravity（AGY）** 纳入 `fullstack-project-generator` 一等公民支持矩阵（与 Claude Code、Codex 并列），在不引入外部运行时依赖、不破坏宿主沙箱边界的前提下，贯通 **Skill 分发 → 非阻断 Lifecycle Hook 自动埋点 → 跨沙箱事件中转 → `transcript.jsonl` 真实 Token 计量 → 遥测与本地观测工作台 `antigravity` 维度展示**全链路。

## 目标

- **统一安装与卸载**：扩展 `scripts/install.sh` 支持 `--tools antigravity`（兼容项目级 `.agents/skills/` 与用户级 `~/.gemini/config/skills/` 软链分发，按 `--tools` 解耦 `wire_hooks` 与 `--uninstall`，支持 `.agents/hooks.json` 下 `"fpg-telemetry"` 命名空间级幂等接入与清理）。
- **零阻断 Hook 适配**：适配 Antigravity Lifecycle Hooks 协议（stdin camelCase JSON + stdout 强制合法 JSON），用容错外壳保证任意早退、未安装环境、关闭遥测或收集器离线场景下均合法返回 `{}` / `{"decision":"allow"}`，绝不卡死或报错阻断宿主循环。
- **跨沙箱遥测贯通**：解决 Antigravity 默认命令沙箱（禁外网、禁写 `$HOME/.fpg-telemetry`）与宿主非沙箱 Hook 的执行域隔离——沙箱内 `emit.sh` / `plan-sync.sh` 不可写 `$HOME` 时自动回退落盘 `<project_root>/.fpg/telemetry-queue/`，由宿主 `Stop` hook 原子归集并限量补传。
- **真实 Token 计量与归因隔离**：新增 `telemetry/hooks/antigravity_usage.sh`，从 `transcriptPath` JSONL 提取 `PLANNER_RESPONSE` 步级 `input_tokens` / `cache_read_tokens` / `output_tokens` 与实际 `model`，按 `step_index` 快照去重并防对话回退（Rewind）重复计费；通过 `conversationId` 会话绑定防止并行 Subagent 误删或抢占主会话 `.fpg/current-task` 归因。
- **遥测与观测台一等公民维度 + 单一规则源收敛**：`telemetry/src/schema.ts`、`telemetry/web/index.html` 等纳入 `antigravity` 枚举与筛选；收敛本仓库根 `GEMINI.md` 为指向 `AGENTS.md` 的薄补充（对齐 `CLAUDE.md` 与 ADR-010），并在安装器中提示目标项目潜在的 `GEMINI.md` / `AGENTS.md` 双规则冲突。

## 范围

**包含**
- `scripts/install.sh`：新增 `antigravity` 工具目标；重构 `wire_hooks()` / `uninstall_fpg()` 严格遵循 `TOOL_LIST`；实现 `.agents/hooks.json` 的 `"fpg-telemetry"` 命名空间写入/移除与路径存在性短路兜底；检测目标项目 `GEMINI.md` 冲突并告警。
- `telemetry/emit.sh` 与 `telemetry/plan-sync.sh`：当 `$HOME/.fpg-telemetry/queue` 不可写或网络受沙箱限制时，回退写入 `<project_root>/.fpg/telemetry-queue/`；`Stop` hook 归集搬运至主队列后统一投递。
- `telemetry/hooks/`：新增 `antigravity_usage.sh`（按 `step_index` 去重与抗 Rewind 水位状态机）；扩展 `tool_hook.sh`（或专用薄入口 `antigravity_hook.sh` 转调核心逻辑）支持 camelCase 字段解析、`conversationId` 会话归因隔离、`$project_root/AGENTS.md` 哈希计算及强制合法 JSON stdout 输出。
- `telemetry/src/schema.ts`、`telemetry/schema.md`、`telemetry/web/index.html` 及 `telemetry/test/`：`TOOLS` 枚举与前端 Agent 筛选器新增 `antigravity`，补齐单元与集成测试。
- 仓库治理与文档：收敛本仓根 `GEMINI.md` 指回 `AGENTS.md`；更新 `AGENTS.md`、`docs/40-分发与部署指南.md`、`docs/00-决策记录.md`、`telemetry/hooks/README.md` 及目标项目 `.gitignore` 模板（忽略 `.fpg/telemetry-queue/`、`.fpg/current-task` 及含本机路径的 hook 配置提示）。

**不包含**
- 不封装或上架 Antigravity 原生 Plugin（`plugin.json`）及 Marketplace 分发（留入 [Backlog](#风险与-backlog)，现阶段保持与 Claude/Codex 一致的 `install.sh` 软链同构最简方案）。
- 不引入 MCP Server 或 Python 脚本（严格遵守 [ADR-013](../../../00-决策记录.md)）。
- 不要求用户关闭 Antigravity 命令沙箱，也不修改宿主安全/权限策略。
- 不将 Antigravity 专属内置工具（如内置 `browser` / ` generative_ui`）强耦合进通用业务 Skill 正文，保持 8 个核心 Skill 跨宿主中立。

## 终止契约（不可中途放宽）

| 项 | 内容 |
|---|---|
| Definition-of-Done | 在真实 Google Antigravity 宿主环境中，对项目执行 `bash scripts/install.sh --project-dir <proj> --tools antigravity --init` 后：新会话可自动发现并激活 FPG Skill；在默认沙箱开启下跑通 `plan-sync.sh` 与多轮对话（含派发 Subagent），宿主全程零 Hook 报错阻断；收集器与本地观测台（`GET /report` 及 `/stats`）准确呈现 `tool="antigravity"` 的会话/回合事件、`transcript.jsonl` 真实 Token 增量与 E/S/T 归因。单测或脚本模拟 JSON 注入不单独构成 DoD。 |
| DoD 验收证据 | ① 真机 Antigravity 会话发现 `.agents/skills/` 并触发任一 FPG Skill 的脱敏会话/产物记录；② 故障注入（缺失 `env.sh`、`FPG_TELEMETRY_DISABLED=1`、collector 离线）下 Hook 均返回合法 JSON 且退出码 0 的实测记录；③ 真机产生带 `tool="antigravity"`、`attrs.usage.source="antigravity_transcript"` 与精确 E/S/T 归因的 SQLite/API 查询输出 + 观测工作台按 `antigravity` 筛选截图，归档于对应 Sprint `evidence/`。 |
| Sprint 预算上限 | 2（硬上限 = 计划 × 1.2 向上取整 = 3，超出即自动 STOP 进人类 re-baseline） |
| Token 预算上限 | 130k–240k；硬上限 = 上界 × 1.2 ≈ 288k（消耗对照遥测看板 GET /report，不手工记账） |
| 退出场景（必须全绿） | ① 分发发现与非阻断 Hook + 跨沙箱中转真机贯通 ② Transcript 真实 Token 计量与抗污染归因 ③ 观测台 `antigravity` 一等公民维度展示与干净卸载（见下） |
| 明确不做（out-of-scope） | Antigravity `plugin.json` 插件打包与市场分发；MCP Server 封装；要求用户关闭终端沙箱；修改业务 Skill 中立流程以绑定单一宿主专属子工具 |
| 外部依赖与责任人 | 本机 Google Antigravity 运行环境与 Bun >= 1.1 —— Allen 本机已就绪（立项阶段已真机确认 `.agents/` 规范与 `transcript.jsonl` 步级 Token 字段）；无外部审批或远端服务依赖 |
| 杀死条件 | ① Sprint 数触及硬上限 3 或累计 Token 超 288k 自动熔断，交人类 re-baseline；② 若 S001 真机 Spike 证实宿主特定版本限制工作区 `.agents/hooks.json` 执行本地命令且无用户级配置替代，则将自动埋点登记为外部阻塞终态（治理规范 §9.2）升级人类，仅收口 Skill 分发能力；③ 连续 2 个 Sprint 未让任一退出场景转绿则强制停止 |

### 退出场景（DoD 的真实用户流程）

1. **分发发现与非阻断 Hook + 跨沙箱中转真机贯通**：在目标项目运行 `install.sh --tools antigravity --init` 后，Antigravity 会话可识别 `.agents/skills/` 中的 FPG Skill；`SessionStart` 与 `Stop` 在正常及三类故障注入（无 `env.sh`、`DISABLED=1`、collector 不可达）下均稳定输出合法 JSON 且不阻断对话；沙箱内调用的 `emit.sh` / `plan-sync.sh` 自动落盘 `.fpg/telemetry-queue/` 并由宿主 `Stop` hook 归集送达 collector。
2. **Transcript 真实 Token 计量与抗污染归因**：在多轮对话、中途切换模型、派发 Subagent 及对话历史回退（Rewind）场景下，`antigravity_usage.sh` 按 `step_index` 精确计算本回合 `turn_total_tokens` 与输入/缓存/输出分项（Rewind 时重置水位基线而非把历史总量重计入当回合），且并行 Subagent 不会覆盖或提前消费主会话 `.fpg/current-task` 归因。
3. **观测台 `antigravity` 一等公民维度展示与干净卸载**：`GET /stats` 与本地观测台页面 Agent 下拉框支持按 `antigravity` 独立筛选与聚合；本仓库根 `GEMINI.md` 收敛指回 `AGENTS.md` 消除双规则冲突；执行 `install.sh --tools antigravity --uninstall` 精准移除指向本仓库的软链与 `"fpg-telemetry"` hook 命名空间，保留用户自有配置与非 Antigravity 工具配置。

### 入口灵魂拷问核对（含独立视角 Pre-mortem）

| # | 闸门项 | 具体产物与工程对策 |
|---|---|---|
| 1 | DoD 现实性 | 以真机 Antigravity 会话实跑 `install.sh --tools antigravity --init` → 沙箱内 `plan-sync.sh` → 多轮对话触发 `Stop` hook → 本地 collector SQLite 入库与观测台 `/report` 筛选出 `antigravity` 真实记录为准，留存 `evidence/`。 |
| 2 | 独立视角 Pre-mortem（由独立子 Agent 审视） | ① **Hook 空 stdout 或单机死路径入库直接卡死宿主**：S001 用独立容错外壳 `trap` 兜底强制输出合法 JSON，且 `.agents/hooks.json` 命令先判读 `~/.fpg-telemetry/env.sh` 缺失即放行，提示加入 `.gitignore`；② **沙箱 `run_command` 禁外网与禁写 `$HOME` 致细粒度事件/`plan-sync` 100% 丢失**：S001 实现 `<project_root>/.fpg/telemetry-queue/` 沙箱可写回退 + 宿主 `Stop` hook 搬运归集；③ **Subagent 空 `session_id` 偷消费 `.fpg/current-task` 及对话 Rewind 触发 10x 重复计费**：S002 用 `conversationId` 绑定归因所有权 + `step_index` 明细水位抗回退；④ **`AGENTS.md` + `GEMINI.md` 双加载冲突与双倍烧 Token**：S001 先将本仓 `GEMINI.md` 瘦身指回 `AGENTS.md`，并在 `install.sh` 增加目标项目冲突体检；⑤ **`install.sh` 跨工具硬编码污染与用户级路径黑盒**：S001 真机验证 `.agents/skills/` 与 `~/.gemini/config/skills/` 发现行为，并改造 `wire_hooks`/`uninstall_fpg` 按 `--tools` 与 `"fpg-telemetry"` 命名空间隔离。 |
| 3 | 最硬外部依赖 | 本机 Google Antigravity 宿主与 Bun >= 1.1（Allen 已具备，无待批外部依赖）。 |
| 4 | 范围反向定义 | 不做 `plugin.json` 打包/市场发布、不做 MCP 化、不破除宿主沙箱、不把宿主专属工具写死进通用业务 Skill。 |
| 5 | 最小可证伪切片 | S001 首切片即在真机跑通「`.agents/skills` 发现 + `.agents/hooks.json` 非阻断触发 + 沙箱队列归集到 collector」最小端到端闭环。 |
| 6 | 证据真实性边界 | JSON 解析边界/Rewind/故障分支可用 `bun test` fixture 验证；Skill 发现、Hook 不阻断宿主、跨沙箱队列归集、真实 `transcript.jsonl` 入库与页面展示必须由真机 Antigravity 会话产出。 |
| 7 | 杀死条件 | Sprint > 3 或 Token > 288k 熔断；宿主机制硬阻断 `.agents/hooks.json` 时升级人类并降级收口；连续 2 Sprint 无退出场景转绿即停。 |
| 8 | 最硬执行路径 Spike 前置 | 立项前已真机核实当前会话 `transcript.jsonl` 含 `PLANNER_RESPONSE` 步级 Token 字段（`input_tokens`/`cache_read_tokens`/`output_tokens`）；S001 第一个 Task 先在真机实测 `.agents/hooks.json` 同步阻塞 stdout 契约、Subagent 事件触发行为与 `.agents/skills/` 扫描优先级，再进入脚本编码。 |

## 结构决策

Epic + 2 Sprint（[治理规范 §10](../../../../project-template/references/iteration-governance.md)）。S001 锚定退出场景 ①（真机 Spike 前置 + `install.sh` 分发与卸载解耦 + 非阻断 Hook 外壳 + 跨沙箱中转队列 + 本仓 `GEMINI.md` 收敛）；S002 锚定退出场景 ②③（`antigravity_usage.sh` 步级抗回退计量 + `conversationId` 防 Subagent 抢占归因 + `schema`/观测台 `antigravity` 维度接入与端到端真机验收）。规划期一次定死并冻结；执行期不重判，改深度须人类批准 re-baseline。

## Sprint 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 估计Token | 追溯成功标准 | 证据 |
|---|---|---|---|---|---|---|---|---|
| S001 | 真机Spike·分发与非阻断Hook通路 | Must Deliver | — | 否 | 已完成 | 65k–120k | 退出场景 ①（兼顾 ③ 卸载与规则收敛） | [plan](sprints/S001-spike-install-hook/plan.md) ・ [evidence](sprints/S001-spike-install-hook/evidence/s001-verification.md) |
| S002 | Transcript计量·归因隔离与观测台接入 | Must Deliver | S001 | 否 | 执行中 | 65k–120k | 退出场景 ②③ | [plan](sprints/S002-transcript-usage-observatory/plan.md) |

> Task 明细在各 Sprint 启动时由 `sprint-plan` 生成至 `sprints/S00N-*/plan.md`（每 Sprint Task 数严格 ≤ 4），本文只维护 Sprint 级直接子项。S001 预拆方向：`T001 真机 Spike（Skill 发现 + Hook stdout 契约 + Subagent/Rewind 样本）` → `T002 install.sh 支持 antigravity 与 GEMINI.md 收敛` → `T003 跨沙箱 .fpg/telemetry-queue 中转与非阻断 Hook 壳 + 场景 ① 真机验证`。S002 预拆方向：`T001 schema 与观测台新增 antigravity 维度` → `T002 antigravity_usage.sh 抗回退计量与 conversationId 归因隔离` → `T003 全量测试回归与场景 ②③ 真机端到端验收`。测量值一律由遥测采集，不在 `plan.md` 手填。

## 关键路径

| 分类 | 项 | 说明 |
|---|---|---|
| Must Deliver | S001 → S002 | S001 打通分发、非阻断 Hook 外壳与跨沙箱投递底座后，S002 在其上接入精确 Token 计量、归因隔离与观测台维度，二者串行构成关键路径 |
| Must Verify | 退出场景 ①②③ 真机端到端验证 | 场景 ① 在 S001 末真机验收；场景 ②③ 及全链路回归在 S002 末集中真机验收 |
| Supporting | 本仓 `GEMINI.md` 瘦身指回 `AGENTS.md` 与文档同步 | 控制在单切片内随 S001/S002 收口完成，不单独拆薄 Sprint |

## Mermaid 前序依赖图（Sprint 关系）

```mermaid
graph LR
  S001[S001 真机Spike与非阻断Hook通路] --> S002[S002 Transcript计量与观测台接入]
```

## 并行边界

- **Sprint 间不并行**：S002 的 Token 采集与归因逻辑依赖 S001 确定的真机 Hook payload 样本、非阻断外壳及跨沙箱队列通道。
- **Sprint 内可隔离并行点**：
  - S001 内在 `T001` 真机 Spike 结论落定后，`scripts/install.sh` 改造与 `telemetry/emit.sh` 沙箱队列回退可按文件边界并行。
  - S002 内 `telemetry/src/schema.ts` + `telemetry/web/index.html` 维度扩展可与 `telemetry/hooks/antigravity_usage.sh` 脚本开发并行，最后在 `tool_hook.sh` 汇合联调。
- **共享冲突文件（必须串行修改）**：`scripts/install.sh`、`telemetry/hooks/tool_hook.sh`、`telemetry/emit.sh`、`telemetry/src/schema.ts`。
- **总账职责**：`docs/iteration/plan.md` 与本 `plan.md` 仅由协调线程更新并执行 `plan-sync.sh`；子线程只写各自授权范围与测试文件。

## 验收标准

- `bash scripts/install.sh --project-dir <tmp> --tools antigravity --init --dry-run` 与真实执行幂等无报错：仅创建 `.agents/skills/*` 软链与 `.agents/hooks.json` 的 `"fpg-telemetry"` 命名空间配置，不污染 `.claude/` 或 `.codex/`；`--uninstall` 干净移除软链与对应命名空间键，保留同文件其他自定义 hook。
- Antigravity Hook 入口在正常执行、缺失 `~/.fpg-telemetry/env.sh`、`FPG_TELEMETRY_DISABLED=1`、collector 超时/离线、子脚本异常五种场景下，stdout 均严格为单行合法 JSON（`SessionStart` 为 `{}`，`Stop` 为 `{"decision":"allow"}`），退出码恒为 `0`，单次阻塞耗时受控（≤ 2s）。
- 在默认沙箱限制（禁外网、禁写 `$HOME`）下运行 `emit.sh` 与 `plan-sync.sh`，事件可靠落盘 `<project_root>/.fpg/telemetry-queue/`，并在下一次宿主 `Stop` hook 执行时搬运至主队列投递入库，按 `event_id` 幂等不丢不重。
- `antigravity_usage.sh` 正确汇总 `transcript.jsonl` 中已完成的 `PLANNER_RESPONSE` 步级 Token（`input_tokens`、`cache_read_tokens`、`output_tokens`）及模型名；多轮求差准确，遇到对话 Rewind 时安全重置水位基线而不产生暴冲增量；无效/路径穿越 `conversationId` 静默拒绝。
- 主会话 `.fpg/current-task` 绑定 `conversationId`，并行 Subagent 触发的会话事件不清理、不冒领主会话 E/S/T 归因；`$project_root/AGENTS.md` 哈希在子目录 `cwd` 或 `.agents/` 工作目录下均计算正确。
- `telemetry/src/schema.ts` 的 `TOOLS` 包含 `"antigravity"`；`GET /stats` 与本地观测工作台 `telemetry/web/index.html` 支持 `antigravity` 独立筛选展示。
- 本仓库根 `GEMINI.md` 精简为指向 `AGENTS.md` 的 Antigravity/Gemini 专属补充，消除过时流水线描述；新增 ADR 记录 Antigravity 接入与跨沙箱队列决策。
- `cd telemetry && bun test` 全绿；`bash project-template/bin/fpg-check.sh plan-lint` 与 `gate` 对本 Epic 及下属 Sprint `plan.md` 判定通过（0 硬阻断）。

## 风险与 Backlog

| 项 | 状态 | 优先级 | 复杂度 | 估计Token | 建议阶段 | 依赖 | 不做的危害 | 验收标准 | 不进当前 Sprint 原因 |
|---|---|---|---|---|---|---|---|---|---|
| Antigravity 原生 Plugin（`plugin.json`）打包分发 | 搁置 | P2 | Medium | 30k–60k | 后续独立评估 | E004 软链与 Hook 契约稳定 | 无法直接在 Antigravity 插件面板一键开关整套自定义 | 提供可选 `plugins/fpg/plugin.json` 且与 `.fpg/` 公共参考兼容 | 现阶段沿用 `install.sh` 软链与 Claude/Codex 同构最简，避免双套分发维护成本 |
| `.agents/skills.json` 声明式路径注册模式 | 搁置 | P3 | Low | 15k–25k | 后续可选增强 | 真机验证相对/绝对路径跨机行为 | 软链在少数特殊文件系统或团队共享配置下不如 JSON 声明直观 | 支持可选生成 `.agents/skills.json` 指向共享目录且不暴露个人绝对路径 | 软链已满足单机与项目级同名跳过语义，不做投机性双方案 |
| 用户级全局 `~/.gemini/config/hooks.json` 自动合并 | 搁置 | P3 | Low | 15k–30k | 后续可选增强 | S001 命名空间 JSON 合并工具函数 | `--scope user` 安装时需手动合并全局 hook | `--scope user --wire-hooks` 非破坏性合并全局 `"fpg-telemetry"` 键 | 默认推荐 `--scope project`，先把项目级闭环做扎实 |
