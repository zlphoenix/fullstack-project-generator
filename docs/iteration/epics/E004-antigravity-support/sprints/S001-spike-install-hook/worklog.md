# E004/S001 过程日志（worklog）

> 本文件仅记录实现与决策过程事实；Task/Sprint 状态真源见遥测看板与各级 `plan.md`。

## T001 真机Spike：验证发现路径、沙箱写边界与会话结构

- 执行 `fpg-check.sh gate` 确认 `E004` 预算与终止契约准入无阻断。
- 在真实 Antigravity 会话沙箱内探测环境变量与文件系统写边界：
  - 发现宿主原生向 `run_command` 注入 `ANTIGRAVITY_CONVERSATION_ID`、`ANTIGRAVITY_AGENT`、`ANTIGRAVITY_LS_VERSION`；可直接用 `ANTIGRAVITY_CONVERSATION_ID` 绑定 `.fpg/current-task` 的 `session_id`。
  - 证实沙箱内写 `$HOME/.fpg-telemetry` 返回 `Operation not permitted`，而写工作区 `.fpg/telemetry-queue/` 允许，确立「沙箱写 `.fpg/telemetry-queue/` → 宿主 `Stop` hook 原子搬运至 `$HOME/.fpg-telemetry/queue`」的中转方案。
  - 对比主会话与 Subagent 真实 `transcript.jsonl`，确认主会话含 `"source":"USER_EXPLICIT"` 而 Subagent 仅含 `"source":"SYSTEM"`，形成 `session_id` 精确匹配 + Subagent 判别双重归因保护设计。
- 完整实证结论归档至 [`evidence/t001-spike-findings.md`](evidence/t001-spike-findings.md)。

## T002 install.sh 支持 antigravity 分发卸载与 GEMINI.md 收敛

- 扩展 `scripts/install.sh`：
  - 新增 `normalize_tool`（兼容 `antigravity` / `agy`）、`RESOLVED_TOOLS` 与 `has_tool`，映射项目级 `.agents/skills` 与用户级 `~/.gemini/config/skills`。
  - 解耦 `wire_hooks()` 与 `uninstall_fpg()` 按工具执行；新增 `wire_antigravity_hooks()` / `unwire_antigravity_hooks()`，使用 `bun`/`node` 对 `.agents/hooks.json` 的 `"fpg-telemetry"` 命名空间进行原子 JSON 合并与卸载清理，命令内通过 `~/.fpg-telemetry/env.sh` 动态解析 `$FPG_HOME` 并在缺失时短路输出合法 JSON，不写入本机绝对路径。
  - 在 `deploy_common()` 增加目标项目 `GEMINI.md` 未引用 `AGENTS.md` 时的双规则冲突告警。
- 收敛本仓库根 `GEMINI.md` 指回 `AGENTS.md`；同步更新 `scripts/AGENTS.md`、`project-template/AGENTS.md`、`project-template/references/execution-card.md`（归因标记自动读取 `ANTIGRAVITY_CONVERSATION_ID`）与 `.gitignore`。
- 在 `telemetry/test/metrics.test.ts` 新增安装/合并/卸载/冲突提示/用户级路径单元测试并通过。

## T003 非阻断 antigravity_hook.sh 外壳与跨沙箱队列归集

- 升级 `telemetry/emit.sh`：
  - 未显式传 `FPG_TOOL` 且检测到 `ANTIGRAVITY_AGENT` 或 `ANTIGRAVITY_CONVERSATION_ID` 时自动置 `tool="antigravity"`。
  - 当未显式覆盖 `FPG_TELEMETRY_QUEUE` 且默认 `$HOME/.fpg-telemetry/queue` 不可写（沙箱拦截）时，自动向上查找项目边界回退落盘 `<project_root>/.fpg/telemetry-queue/`；显式指定不可写路径仍保留 stderr 磁盘告警语义。
- 新增 `telemetry/hooks/antigravity_hook.sh`（`chmod +x`）：
  - 使用 `trap EXIT HUP INT TERM` 确保任何早退或异常路径唯一输出单行合法 JSON（`Stop`/`PreToolUse` 输出 `{"decision":"allow"}`，其余输出 `{}`）。
  - 在静默子 shell 内解析工作区根、通过 `.pending` 中转将 `<project_root>/.fpg/telemetry-queue/*.json` 原子搬运至主队列后调用 `tool_hook.sh antigravity`。
- 升级 `telemetry/hooks/tool_hook.sh`：
  - 使用屏蔽转义引号的 `awk` 提取器替代贪婪 `sed`，防止 `lastUserInput` 中嵌套转义 JSON 伪造 `hookEventName` / `cwd`。
  - 支持 camelCase 字段回退、`ANTIGRAVITY_LS_VERSION` 版本记录、`$project_root/AGENTS.md` 哈希兜底，以及对不含 `USER_EXPLICIT` 的 Subagent transcript 禁止清理/消费未绑定的 `.fpg/current-task`。
- 在 `telemetry/test/hook-usage.test.ts` 新增故障注入、防欺骗、跨沙箱回退与 Subagent 归因隔离测试并通过；在真实沙箱内执行 `plan-sync.sh` 验证自动落盘 `.fpg/telemetry-queue/`。

## 独立验收修复闭环（响应 Independent Evaluator B1/B2/M1/M2/M3）

- 修复 **B1（macOS `/bin/bash` 3.2 `LANG=C.UTF-8` 变量边界崩溃）**：将 `scripts/install.sh` 中所有紧贴中文标点的变量统一改为 `${var}` 形式，并为 `RAW_TOOL_LIST` 补齐 Bash 3.2 空数组保护；在 `metrics.test.ts` 增加 `/bin/bash` + `LANG=C.UTF-8` 回归断言。
- 修复 **B2（补齐第 4 类故障注入、入库幂等测试与归档证据）**：在 `hook-usage.test.ts` 补齐真实 `tool_hook.sh` + 收集器端口不可达（`SessionStart`/`Stop`）及 `EventStore` 幂等入库断言；在 `delivery.test.ts` 新增在线 HTTP 收集器跨沙箱归集与重复投递幂等测试；生成 [`evidence/s001-verification.md`](evidence/s001-verification.md)。
- 清理 **M1/M2/M3**：清理未使用的临时会话文件设计（直接由宿主原生环境变量 `ANTIGRAVITY_CONVERSATION_ID` 承载）；补齐无 `hooks.json` 时 `--uninstall` 清理空 `.agents/` 目录；将跨队列 `mv` 升级为 `.pending` 中转 + 同目录原子 `rename`。
