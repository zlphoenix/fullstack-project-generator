# E004/S002 Transcript计量·归因隔离与观测台接入

> 父级：[E004 plan.md](../../plan.md) ・ 前置已完成：[S001 plan.md](../S001-spike-install-hook/plan.md)。
> 锚定退出场景：② Transcript 真实 Token 计量与抗污染归因、③ 观测台 `antigravity` 一等公民维度展示与文档闭环。

## 终止契约（不可中途放宽）

| 项 | 内容 |
|---|---|
| Definition-of-Done | `telemetry/src/schema.ts`、`GET /stats` 与本地观测台（`telemetry/web/index.html` 及 `/api/events?agent=antigravity`）将 `antigravity` 作为独立一等公民维度校验、聚合与筛选；`antigravity_usage.sh` 从 `transcript.jsonl` 按 `step_index` 快照去重提取真实输入/缓存/输出增量与模型名，在多轮追加、对话回退（Rewind）及中途模型切换下准确无暴冲；基于真机会话数据完成端到端入库与观测台查询实证，并通过独立 `fpg-iteration-review` 验收。 |
| DoD 验收证据 | ① `bun test` 全量通过输出；② `antigravity_usage.sh` 多轮/Rewind/模型切换/非法会话 ID 单测与真机脱敏 `transcript.jsonl` 解析输出；③ 本地收集器 + 观测台 `/stats` 与 `/api/events?agent=antigravity` 真实 HTTP 响应快照及 HTML 筛选项校验，归档于 `evidence/`。 |
| Sprint 预算上限 | 1（对应 E004 第 2 个也是最后一个计划 Sprint） |
| Token 预算上限 | 65k–120k；硬上限 = 144k（消耗对照遥测看板 GET /report，不手工记账） |
| 退出场景（必须全绿） | ② Transcript 步级抗回退计量与归因隔离 ③ `schema` / 观测台 `antigravity` 维度筛选与全仓文档一致性 |
| 明确不做（out-of-scope） | Antigravity 原生 `plugin.json` 打包；MCP Server 形态；改动业务生成代码模板 |
| 外部依赖与责任人 | 本机 Bun >= 1.1 与当前真实 Antigravity 会话日志（Allen 本机已具备） |

## 结构决策

单 Sprint 包含 3 个精确 Task（`T001`–`T003`，严格 ≤ 4），不拆 Task 子目录；过程记录于 [`worklog.md`](worklog.md)，验证事实记录于 [`smoke-report.md`](smoke-report.md)。

## 选定 Story 与验收场景（Given / When / Then）

### Story US-4-003：遥测 Schema 与观测工作台一等公民支持
- **Scenario 1（Schema 保真校验）**：**Given** 一条携带 `"tool": "antigravity"` 的遥测事件，**When** 经过 `validateEvent()` 与 `EventStore` 入库，**Then** `event.tool` 原样保留为 `"antigravity"`（不再降级为 `"unknown"`）。
- **Scenario 2（统计与观测台独立维度）**：**Given** 库中同时存在 `claude`、`codex`、`antigravity` 事件，**When** 请求 `GET /stats` 与 `GET /api/events?agent=antigravity` 并加载观测台首页，**Then** `dims.agent` 独立列出 `antigravity` 且不污染 `dims.skill`，事件筛选仅返回 `antigravity` 记录，前端 `<select id="agent">` 含 `<option>antigravity</option>`。
- **Scenario 3（跨工具文档与 ADR 闭环）**：**Given** 仓库根 `AGENTS.md`、`docs/40-分发与部署指南.md`、`docs/00-决策记录.md` 与 `skills/{sprint-plan,project-qa}/SKILL.md`，**When** 执行规范与行数门禁检查，**Then** 全部包含 Antigravity 接入规范、`ANTIGRAVITY_CONVERSATION_ID` 归因绑定与 ADR-023 记录，且各 `SKILL.md` 正文 < 500 行。

### Story US-4-004：Transcript 步级快照抗回退 Token 计量与模型解析
- **Scenario 1（多步累加与多轮增量）**：**Given** `transcript.jsonl` 含多条 `source:"MODEL", type:"PLANNER_RESPONSE", status:"DONE"` 记录，**When** 连续两轮触发 `antigravity_usage.sh`，**Then** 首轮输出累计总和，次轮仅输出新增 `step_index` 的 `turn_total_tokens`、`turn_input_tokens`、`turn_cached_input_tokens`、`turn_output_tokens`。
- **Scenario 2（对话回退 Rewind 防暴冲）**：**Given** 状态快照已记录 `step 5` 与 `step 12`，用户回退历史消息删除或重跑 `step 12`（总累计下降或同步重算），**When** 触发 `antigravity_usage.sh`，**Then** 仅未变更的历史步不重复计费：纯截断无新步时输出 `turn_total_tokens: 0`（`measurement: "transcript_rewound_baseline_reset"`），回退后重跑新步时仅计入新生成步的精确 Token（`measurement: "rewound_step_delta"`），绝不将整段历史总量重复计入。
- **Scenario 3（Auto 模型名解析与非法 ID 防护）**：**Given** Hook stdin 传 `"modelName": "auto"` 而 `transcript.jsonl` 最新推理步记录了真实 `"model": "gemini-4-carbon-medium"`，**When** 触发 `Stop` hook，**Then** 事件 `attrs.requested_model` 记录 `"auto"`、`attrs.model` 解析为真实模型名；且路径穿越 `conversationId`（如 `../bad`）被静默拒绝不写状态文件。

## Task 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|---|---|
| T001 | 遥测 Schema、观测工作台与治理文档接入 antigravity 维度 | Must Deliver | — | 是(与 T002) | 已完成 | 20k–40k | `telemetry/test/web.test.ts` ・ [ADR-023](../../../../00-决策记录.md) |
| T002 | antigravity_usage.sh 步级快照抗回退计量与 Auto 模型解析 | Must Deliver | — | 是(与 T001) | 已完成 | 25k–45k | `telemetry/test/hook-usage.test.ts` |
| T003 | 真机 Transcript 端到端实证、全量回归与 Epic 独立验收 | Must Verify | T001, T002 | 否 | 执行中 | 20k–35k | 待归档 API/浏览器证据与独立审查结论 |

### Task 细则（范围与验收）

- **T001 遥测 Schema、观测工作台与治理文档接入 antigravity 维度**
  - 允许修改：`telemetry/src/schema.ts`、`telemetry/schema.md`、`telemetry/web/index.html`、`AGENTS.md`、`docs/40-分发与部署指南.md`、`docs/00-决策记录.md`、`skills/sprint-plan/SKILL.md`、`skills/project-qa/SKILL.md`、`telemetry/test/metrics.test.ts`、`telemetry/test/web.test.ts`。
  - 禁止修改：`telemetry/hooks/*`（归属 T002）。
  - 验收标准：`TOOLS` 含 `"antigravity"`；前端下拉框含 `antigravity`；`buildStats` 与 `/api/events?agent=antigravity` 过滤准确；ADR-023 与跨工具文档齐备；`SKILL.md` < 500 行。
- **T002 antigravity_usage.sh 步级快照抗回退计量与 Auto 模型解析**
  - 允许修改：`telemetry/hooks/antigravity_usage.sh`、`telemetry/hooks/tool_hook.sh`、`telemetry/hooks/README.md`、`telemetry/test/hook-usage.test.ts`。
  - 禁止修改：`telemetry/src/*`、`telemetry/web/*`（归属 T001）。
  - 验收标准：`antigravity_usage.sh` 按 `step_index` 快照去重并防 Rewind 重复计费；`tool_hook.sh` 在 `modelName="auto"` 时从 usage 提取真实模型并保留 `requested_model="auto"`；单测覆盖正常多轮、重复同 `step_index`、Rewind 截断、Rewind 重跑、模型切换与非法 ID。
- **T003 真机 Transcript 端到端实证、全量回归与 Epic 独立验收**
  - 允许修改：`docs/iteration/epics/E004-antigravity-support/**`、`docs/iteration/plan.md`（收口汇总）及独立审查发现的缺陷最小修复。
  - 验收标准：用真实会话脱敏 `transcript.jsonl` + 本地收集器跑通 `install.sh` → `plan-sync.sh` → `antigravity_hook.sh` → `/stats` & `/api/events?agent=antigravity` 完整闭环并留存 `evidence/`；`bun test` 全绿；独立子 Agent 按 `fpg-iteration-review` 完成 `E004` 验收并给出 `ACHIEVED` 裁定。

## Mermaid 前序依赖图（Task 关系）

```mermaid
graph LR
  T001[T001 Schema与观测台维度] --> T003[T003 端到端实证与独立验收]
  T002[T002 Transcript抗回退计量] --> T003
```

## 并行边界

- `T001`（服务端 `schema.ts`、前端 `index.html`、文档）与 `T002`（`telemetry/hooks/*` 与 `hook-usage.test.ts`）修改文件完全正交，无共享冲突文件。
- `T003` 汇合验证 `T001` + `T002` 的端到端集成效果，并由独立子 Agent 执行 `fpg-iteration-review`。

## API / DB 变更清单

- **Schema 枚举扩展（向后兼容）**：`telemetry/src/schema.ts` 的 `TOOLS` 扩展为 `["claude", "codex", "antigravity", "unknown"]`；SQLite 表结构无需迁移（`events.tool` 列为 `TEXT`）。
- **前端筛选项扩展**：`telemetry/web/index.html` 的 `<select id="agent">` 增加 `<option>antigravity</option>`。

## 验收标准

- `cd telemetry && bun test` 全部通过（0 失败）。
- `fpg-check.sh` 对 `E004`、`S001`、`S002` 全部检查项 0 硬阻断 / 0 提示。
- 退出场景 ①②③ 均有真实运行证据归档，独立 `fpg-iteration-review` 结论为 `ACHIEVED`。
