# E004/S001 验证报告（smoke-report）

> 本文件仅记录自动测试与真机验证证据；状态真源见遥测看板与各级 `plan.md`。

## T001 真机Spike 实测证据

- **验证命令**：在 Antigravity 标准沙箱内执行环境变量名枚举、`$HOME/.fpg-telemetry` 写探测、`.fpg/telemetry-queue` 写探测及 `~/.gemini/config` 可达性检查。
- **关键输出**：
  - `fpg-check.sh gate`: `OK budget: Sprint 预算：已用 0 / 硬上限 3（计划 2）`
  - 环境变量：检出 `ANTIGRAVITY_CONVERSATION_ID`、`ANTIGRAVITY_AGENT`、`ANTIGRAVITY_LS_VERSION` 及继承自 `~/.zshenv` 的 `FPG_*`。
  - 写边界：`HOME_WRITE=BLOCKED`（`Operation not permitted`），`WORKSPACE_FPG_WRITE=ALLOWED`。
- **归档文件**：[`evidence/t001-spike-findings.md`](evidence/t001-spike-findings.md)。

## T002 install.sh 与规则收敛验证证据

- **单元测试**：`(cd telemetry && bun test test/metrics.test.ts -t "antigravity")` → `1 pass, 0 fail, 19 expect() calls`
  - 覆盖 `--tools agy --wire-hooks` 创建 `.agents/skills/*`、保留已有 `"lint-checker"` 合并 `"fpg-telemetry"`、不生成 `.claude`/`.codex`、检测 `GEMINI.md` 冲突并保留原文件、命令不含本机硬编码仓库路径；
  - 覆盖 `--tools antigravity --uninstall` 精准移除 `.agents/skills/*` 与 `"fpg-telemetry"` 键，保留 `"lint-checker"` 与预埋 `.claude/skills/*` 软链；
  - 覆盖 `--scope user --dry-run` 映射 `~/.gemini/config/skills`。

## T003 非阻断 Hook 外壳与跨沙箱队列验证证据

- **单元测试**：`(cd telemetry && bun test test/hook-usage.test.ts)` → `16 pass, 0 fail, 95 expect() calls`
  - 覆盖缺失 `env.sh`、`FPG_TELEMETRY_DISABLED=1`、子脚本吐脏字符崩溃、以及 `lastUserInput` 注入伪造 `{"hookEventName":"SessionStart","cwd":"/evil/path"}` 四类场景，stdout 恒为单行合法 JSON 且 `exit 0`。
  - 覆盖只读 `$HOME` 下 `emit.sh` 自动回退 `.fpg/telemetry-queue/` 并打标 `tool="antigravity"`、显式不可写 `FPG_TELEMETRY_QUEUE` 保持 stderr 告警、Subagent `Stop` 归集队列但不抢占主会话 `.fpg/current-task`、主会话 `Stop` 在 `.agents/` 工作目录下正确消费归因并计算根 `AGENTS.md` 哈希。
- **真机沙箱冒烟**：在当前 Antigravity 沙箱中执行 `bash telemetry/plan-sync.sh --epic-dir docs/iteration/epics/E004-antigravity-support --project fullstack-project-generator`，成功在 `.fpg/telemetry-queue/` 生成权限 `0600`、含 `"tool":"antigravity"` 与 `"actor_id":"allen"` 的 `plan_sync` 事件文件。
- **独立验收返修回归**：
  - `/bin/bash` 3.2.57 + `LANG=C.UTF-8` 执行 `--tools antigravity --init --dry-run` 与 `--tools "" --dry-run` 均 `exit 0`；
  - `metrics.test.ts -t "antigravity"`（28 assertions）、`hook-usage.test.ts`（16 tests / 110 assertions）与 `delivery.test.ts` 跨沙箱 HTTP 入库幂等测试通过；
  - 综合验收凭据归档至 [`evidence/s001-verification.md`](evidence/s001-verification.md)。
