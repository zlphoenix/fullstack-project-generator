# E004/S001 真机Spike·分发与非阻断Hook通路

> 父级：[E004 plan.md](../../plan.md)。锚定退出场景：① 分发发现与非阻断 Hook + 跨沙箱中转真机贯通（兼顾退出场景 ③ 中的干净卸载与 `GEMINI.md` 单一真源收敛）。
> 规范依据：[`scripts/AGENTS.md`](../../../../../scripts/AGENTS.md) ・ [`telemetry/AGENTS.md`](../../../../../telemetry/AGENTS.md)。

## 终止契约（不可中途放宽）

| 项 | 内容 |
|---|---|
| Definition-of-Done | `install.sh --tools antigravity` 支持项目级/用户级软链分发、`.agents/hooks.json` 的 `"fpg-telemetry"` 命名空间幂等接入与干净卸载（不污染 `.claude`/`.codex`）；`antigravity_hook.sh` 在正常与三类故障注入下 100% 输出单行合法 JSON 且退出码为 0；沙箱内不可写 `$HOME` 时 `emit.sh` / `plan-sync.sh` 自动落盘 `<project_root>/.fpg/telemetry-queue/` 并由 `Stop` hook 归集送达收集器；本仓根 `GEMINI.md` 收敛指回 `AGENTS.md`。 |
| DoD 验收证据 | `evidence/t001-spike-findings.md` 真机探测记录 + `install.sh --tools antigravity` 安装/卸载实测记录 + `antigravity_hook.sh` 四种故障注入输出校验 + 沙箱队列归集单测与真机运行证据（归档于 `evidence/`）。 |
| Sprint 预算上限 | 1（本 Sprint 对应独立退出场景 ①） |
| Token 预算上限 | 65k–120k；硬上限 = 144k（消耗对照遥测看板 GET /report，不手工记账） |
| 退出场景（必须全绿） | ① `.agents/skills` 分发发现 + `.agents/hooks.json` 零阻断 JSON 返回 + `.fpg/telemetry-queue` 跨沙箱归集贯通 |
| 明确不做（out-of-scope） | `transcript.jsonl` 步级 Token 解析（`antigravity_usage.sh`）、`schema.ts` 与观测台 `antigravity` 枚举筛选（归属 S002） |
| 外部依赖与责任人 | 本机 Antigravity 宿主与 Bun >= 1.1（Allen 本机已具备） |

## 结构决策

单 Sprint 包含 3 个精确 Task（`T001`–`T003`，严格 ≤ 4），不拆 Task 子目录；过程记录于 [`worklog.md`](worklog.md)，验证事实记录于 [`smoke-report.md`](smoke-report.md)。

## 选定 Story 与验收场景（Given / When / Then）

### Story US-4-001：Antigravity 安装分发与双规则收敛
- **Scenario 1（按工具隔离安装）**：**Given** 一个空白或已有项目的目录，**When** 执行 `bash scripts/install.sh --project-dir <proj> --tools antigravity --init`，**Then** 仅创建 `<proj>/.agents/skills/*` 软链与 `<proj>/.agents/hooks.json` 的 `"fpg-telemetry"` 命名空间配置，不生成 `.claude/` 或 `.codex/`。
- **Scenario 2（命名空间共存与干净卸载）**：**Given** `<proj>/.agents/hooks.json` 已存在团队自定义的 `"lint-checker"` 键，**When** 依次执行 `--tools antigravity --wire-hooks` 与 `--tools antigravity --uninstall`，**Then** 安装时保留 `"lint-checker"` 并写入 `"fpg-telemetry"`，卸载时仅移除指向 `$FPG_HOME` 的软链与 `"fpg-telemetry"` 键，`"lint-checker"` 原样保留。
- **Scenario 3（双规则冲突提示）**：**Given** 目标项目已存在未引用 `AGENTS.md` 的 `GEMINI.md`，**When** 运行 `install.sh --tools antigravity`，**Then** 输出明确的冲突告警但绝不覆盖用户 `GEMINI.md`；且本仓库根 `GEMINI.md` 已精简为指回 `AGENTS.md` 的薄指针。

### Story US-4-002：零阻断 Hook 外壳与跨沙箱遥测队列贯通
- **Scenario 1（Hook 任意异常零阻断）**：**Given** `.agents/hooks.json` 已接入 `antigravity_hook.sh`，**When** 分别注入「缺失 `~/.fpg-telemetry/env.sh`」「`FPG_TELEMETRY_DISABLED=1`」「收集器端口不可达」「子脚本抛错」四种场景触发 `SessionStart` 与 `Stop`，**Then** stdout 恒为单行合法 JSON（`{}` 或 `{"decision":"allow"}`），退出码恒为 `0`。
- **Scenario 2（沙箱落盘回退）**：**Given** 在 Antigravity 默认沙箱内 `$HOME/.fpg-telemetry/queue` 被拦截不可写，**When** 在项目目录调用 `emit.sh` 或 `plan-sync.sh`，**Then** 事件自动原子落盘至 `<project_root>/.fpg/telemetry-queue/*.json` 且退出码为 `0`（显式指定不可写 `FPG_TELEMETRY_QUEUE` 时仍保持原磁盘告警语义）。
- **Scenario 3（宿主 Stop 归集补传）**：**Given** `<project_root>/.fpg/telemetry-queue/` 中已有沙箱产生的待发事件，**When** 宿主非沙箱环境触发 `antigravity_hook.sh`（`Stop`），**Then** 待发文件被原子搬运归集至主队列并限量投递入库，不丢失且按 `event_id` 幂等不重复。

## Task 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|---|---|
| T001 | 真机Spike：验证发现路径、沙箱写边界与会话结构 | Must Deliver | — | 否 | 已完成 | 10k–20k | [t001-spike-findings.md](evidence/t001-spike-findings.md) |
| T002 | install.sh 支持 antigravity 分发卸载与 GEMINI.md 收敛 | Must Deliver | T001 | 是(与 T003) | 已完成 | 25k–50k | [s001-verification.md](evidence/s001-verification.md) ・ `telemetry/test/metrics.test.ts` |
| T003 | 非阻断 antigravity_hook.sh 外壳与跨沙箱队列归集 | Must Deliver | T001 | 是(与 T002) | 已完成 | 30k–50k | [s001-verification.md](evidence/s001-verification.md) ・ `telemetry/test/hook-usage.test.ts` ・ `telemetry/test/delivery.test.ts` |

### Task 细则（范围与验收）

- **T001 真机Spike**
  - 允许修改：`docs/iteration/epics/E004-antigravity-support/sprints/S001-spike-install-hook/`。
  - 验收标准：实测记录沙箱环境变量（`ANTIGRAVITY_*`）、`$HOME` vs `.fpg/` 写权限、`~/.gemini/config` 路径及主/子会话 `transcript.jsonl` 首步差异。
- **T002 install.sh 支持 antigravity 分发卸载与 GEMINI.md 收敛**
  - 允许修改：`scripts/install.sh`、`scripts/AGENTS.md`、`GEMINI.md`、`.gitignore`、`project-template/AGENTS.md`、`project-template/references/execution-card.md`、`telemetry/test/metrics.test.ts`。
  - 禁止修改：`telemetry/src/` 服务端逻辑、其他未涉及的业务 `skills/*/SKILL.md`。
  - 验收标准：`--tools antigravity`（兼容别名 `agy`）在 `project`/`user` 作用域正确映射 `.agents/skills` 与 `~/.gemini/config/skills`；`wire_hooks` 与 `--uninstall` 严格按工具解耦；`.agents/hooks.json` 无本机硬编码路径且支持 `"fpg-telemetry"` 命名空间合并/清理；本仓 `GEMINI.md` 瘦身指回 `AGENTS.md`；新增安装器测试通过。
- **T003 非阻断 antigravity_hook.sh 外壳与跨沙箱队列归集**
  - 允许修改：`telemetry/emit.sh`、`telemetry/hooks/antigravity_hook.sh`、`telemetry/hooks/tool_hook.sh`、`telemetry/hooks/README.md`、`telemetry/test/delivery.test.ts`、`telemetry/test/hook-usage.test.ts`。
  - 禁止修改：`telemetry/src/schema.ts`、`telemetry/web/`（归属 S002）。
  - 验收标准：`emit.sh` 默认队列不可写时回退 `<project_root>/.fpg/telemetry-queue/` 并自动识别 `ANTIGRAVITY_*` 设置 `tool=antigravity`；`antigravity_hook.sh` 用 `trap` 保证任意路径退出均输出单行合法 JSON，并在宿主侧原子搬运 `.fpg/telemetry-queue/*.json` 至主队列后调用 `tool_hook.sh`；故障注入与归集测试通过。

## Mermaid 前序依赖图（Task 关系）

```mermaid
graph LR
  T001[T001 真机Spike] --> T002[T002 install.sh与规则收敛]
  T001 --> T003[T003 非阻断Hook与跨沙箱队列]
```

## 并行边界

- `T001` 为前置实证，已完成并冻结结论。
- `T002`（改动 `scripts/install.sh`、`GEMINI.md`、`.gitignore`、`metrics.test.ts`）与 `T003`（改动 `telemetry/emit.sh`、`telemetry/hooks/*`、`delivery.test.ts`）修改文件集合完全无交集，具备天然文件隔离边界。
- 总账文件（`docs/iteration/plan.md`、`E004/plan.md`、本 `plan.md`）仅由主协调线程更新。

## API / DB 变更清单

- 无业务 HTTP API 或 SQLite DDL 变更（收集器 `schema.ts` 与前端筛选器变更按计划在 `S002` 执行）。
- 新增本地工作区沙箱中转目录约定：`<project_root>/.fpg/telemetry-queue/`（列入 `.gitignore`）。

## 验收标准

- `bash project-template/bin/fpg-check.sh plan-lint` 对本文件与 `E004/plan.md` 判定通过（0 硬阻断 / 0 提示）。
- 新增安装器与 Hook/跨沙箱队列单元测试全部通过，且真机沙箱内实跑 `plan-sync.sh` 能落盘 `.fpg/telemetry-queue/` 并经 `antigravity_hook.sh` 搬运归集。
