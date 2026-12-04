# GEMINI.md

> 本文件仅保留 **Google Antigravity / Gemini CLI** 宿主专属补充说明。
> **跨工具的唯一事实源见 [AGENTS.md](AGENTS.md)**（仓库结构、8 阶段 Skill 流水线、验证门禁与行为准则均以 `AGENTS.md` 为准，本文件不重复维护以避免漂移，见 [ADR-010](docs/00-决策记录.md)）。

## Antigravity / Gemini 专属接入

将本仓库 Skill 与自动遥测部署到目标项目：

```bash
bash scripts/install.sh --project-dir <项目路径> --tools antigravity --init --dry-run
bash scripts/install.sh --project-dir <项目路径> --tools antigravity --init
```

配置效果：
- **Skills 发现**：项目级软链至 `<project>/.agents/skills/`（`--scope user` 软链至 `~/.gemini/config/skills/`），同名不覆盖。
- **规则加载**：Antigravity 会同时分层加载 `AGENTS.md` 与 `GEMINI.md`；目标项目若有 `GEMINI.md`，请像本文件一样指回 `AGENTS.md`，避免双倍上下文消耗与新旧规范冲突。
- **Lifecycle Hooks**：`--wire-hooks` / `--init` 会在 `<project>/.agents/hooks.json` 下写入 `"fpg-telemetry"` 命名空间（保留文件中其他自定义 hook），自动触发 `telemetry/hooks/antigravity_hook.sh`。
  - `.agents/hooks.json` 包含存在性短路兜底（未安装 `~/.fpg-telemetry/env.sh` 时自动输出合法 JSON 放行），但仍建议按团队习惯决定是否纳入 `.gitignore`。

## 沙箱与多子 Agent 运行注意项

- **跨沙箱遥测中转**：Antigravity 默认在沙箱中执行 `run_command`（拦截 `$HOME` 写入与本地网络）。沙箱内调用 `emit.sh` / `plan-sync.sh` 会自动回退落盘至工作区 `.fpg/telemetry-queue/`，并在回合结束时由宿主非沙箱 `Stop` hook 原子归集补传——**无需为遥测申请关闭沙箱**。
- **会话归因隔离**：宿主在命令环境中原生注入 `ANTIGRAVITY_CONVERSATION_ID`。按 `.fpg/references/execution-card.md` 写入 `.fpg/current-task` 时会自动绑定当前会话 ID，防止并行 Subagent 误删或抢占主会话 E/S/T 归因。
