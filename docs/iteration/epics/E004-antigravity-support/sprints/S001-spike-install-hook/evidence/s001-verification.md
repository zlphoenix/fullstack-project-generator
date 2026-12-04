# E004/S001 综合验收证据（安装卸载 · 四类故障注入 · 跨沙箱归集与 `/bin/bash` 3.2 回归）

> 归档日期：2026-11-28 ・ 对应迭代：[`S001-spike-install-hook/plan.md`](../plan.md)

## 1. macOS 原生 `/bin/bash`（3.2.57 + `LANG=C.UTF-8`）安装器实测

执行命令：
```bash
/bin/bash scripts/install.sh --project-dir /Users/allen/Work/skills/fullstack-project-generator --tools antigravity --init --dry-run
/bin/bash scripts/install.sh --project-dir /Users/allen/Work/skills/fullstack-project-generator --tools "" --dry-run
```
实测结果：
- 退出码：`0`，stderr 为空（已修复 Bash 3.2 下紧贴全角标点的 `$var` 展开及空数组保护）。
- 仅规划软链 `.agents/skills/*` 与写入 `.agents/hooks.json`（命名空间 `"fpg-telemetry"`），未生成 `.claude/` 或 `.codex/`。
- `telemetry/test/metrics.test.ts` 中 `install.sh > --tools antigravity ...` 单测（28 项断言）：覆盖 `.agents/hooks.json` 保留已有 `"lint-checker"` 合并 `"fpg-telemetry"`、命令不含个人机器绝对路径、`GEMINI.md` 双规则冲突提示、`--tools antigravity --uninstall` 精准移除与空 `.agents/` 目录清理、`--scope user` 路径映射 `~/.gemini/config/skills`。

## 2. `antigravity_hook.sh` 四类故障注入与防注入实测

覆盖 `telemetry/test/hook-usage.test.ts`（16 pass / 0 fail / 110 assertions）：
1. **缺失 `~/.fpg-telemetry/env.sh` + 无效 `FPG_HOME`**：`SessionStart` 输出 `{}`，`exit 0`。
2. **显式禁用遥测（`FPG_TELEMETRY_DISABLED=1`）**：`Stop` 输出 `{"decision":"allow"}`，`exit 0`。
3. **收集器端口不可达（`FPG_TELEMETRY_ENDPOINT=http://127.0.0.1:1`，调起真实 `tool_hook.sh` + `emit.sh`）**：`SessionStart` 输出 `{}`，`Stop` 输出 `{"decision":"allow"}`，`exit 0`，事件安全留存离线队列。
4. **内部子脚本吐脏字符并以非零码崩溃 + `lastUserInput` 注入伪造 `{"hookEventName":"SessionStart","cwd":"/evil/path"}`**：外层静默子 shell 与转义引号屏蔽 `awk` 完全隔离污染，stdout 恒为单行合法 `{"decision":"allow"}`，stderr 为空，`exit 0`。

## 3. 跨沙箱 `.fpg/telemetry-queue/` 落盘与宿主归集幂等实测

1. **当前 Antigravity 真机沙箱冒烟**：
   执行 `bash telemetry/plan-sync.sh --epic-dir docs/iteration/epics/E004-antigravity-support --project fullstack-project-generator`：
   - 沙箱自动识别 `ANTIGRAVITY_CONVERSATION_ID` 打标 `"tool":"antigravity"`；
   - 因 `$HOME/.fpg-telemetry/queue` 被沙箱拦截，自动回退落盘 `.fpg/telemetry-queue/<ts>-<uuid>.json`（权限 `0600`）。
2. **宿主侧 `antigravity_hook.sh`（`Stop`）归集与 Subagent 隔离验证**：
   - 采用 `.pending` 临时名 + 同目录 `mv` 跨文件系统安全原子归集至主队列；
   - Subagent（`transcript.jsonl` 首行 `source:"SYSTEM"` 且不含 `USER_EXPLICIT`）触发 `Stop` 时归集队列但不抢占、不清理主会话 `.fpg/current-task`；
   - 主会话触发 `Stop` 时在 `.agents/` 工作目录下正确解析项目根、消费 `.fpg/current-task`、计算根 `AGENTS.md` 哈希；
   - 归集事件全部通过 `validateEvent` 校验，在 `EventStore` 与 HTTP 收集器（`delivery.test.ts`）重复投递同一 `event_id` 保持幂等不重复。

## 4. 治理机械门禁核验

- `fpg-check.sh plan-lint E004/plan.md`：`通过（0 硬阻断 / 0 项提示）`
- `fpg-check.sh plan-lint S001/plan.md`：`通过（0 硬阻断 / 0 项提示）`
- `fpg-check.sh gate E004`：`通过（0 硬阻断 / 0 项提示）`
- `fpg-check.sh narrative-consistency E004`：`通过（0 硬阻断 / 0 项提示）`
