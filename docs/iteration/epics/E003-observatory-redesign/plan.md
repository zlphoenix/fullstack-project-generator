# E003 研发观测与持续改进 Implementation Plan

> For agentic workers: 使用 subagent-driven-development 执行独立任务，保持同一模型重试。用户已批准设计和实现，无需重复询问。

**Goal:** 本地网站贯通交付观测、变更追溯、Git 证据、每周复盘和基准决策。
**Architecture:** Bun HTTP 同源 API + SQLite 独立数据；静态原生前端；远程 Git adapter 与开发机采集隔离。
**Tech Stack:** Bun >=1.1、TypeScript、shell、HTML/CSS/JS，零外部运行依赖。
**Spec:** [design.md](design.md)

## Global Constraints

- 复用当前 checkout 的 `codex/observatory-redesign` 分支；不创建不符合用户 `.worktrees` 位置要求的托管 worktree。
- 不变更业务计划状态；历史/未知/估算必须可见；凭据仅 env 引用。
- 项目约定：代码仅 TS/Bun + shell，前端原生零依赖；遥测永不阻断宿主。
- 新增功能先用真实 SQLite/HTTP/Git fixture 写行为测试，观察失败，再实现并验证。

## Task 1 存储、指标和查询 API

负责 `observatory-store.ts`、`insights.ts`、`observatory-api.ts` 及测试。消费 EventStore 旧事件；输出 design.md 的 record API 与 overview/tasks/events/plans/changes 查询。
- [x] 写失败测试：修订历史、隔离项目、多维查询、缺失 Token、预算区间、状态/变更及鉴权。
- [x] `bun test test/observatory.test.ts` 确认新功能缺失导致失败。
- [x] 实现 SQLite 新表/纯函数/API。`put('note','n1','p',{reason:'需求调整'})` 后再次 put 应有 history 长度 2，旧内容保留；同内容不额外修订。
- [x] 同测试通过，检查旧库迁移和 SQL 参数化。

## Task 2 Git 接入与采集

负责 `integrations.ts`、`collect.ts`、hooks 与采集测试；消费上述 records 接口。输出 `/sync`、后台轮询 stop、本地 Git CLI 与元数据/选定证据。
- [x] 先测试真实 HTTP fixture 的分页/429/失败游标/去重，以及临时 Git 仓库采集。
- [x] `bun test test/integrations.test.ts` 观察失败。
- [x] 实现 GitLab/GitHub read-only adapters、显式关联、文档 permalink、env secret 引用与安全错误；usage 按增量分类并记录版本。
- [x] 测试通过；不触碰用户实际 hook 安装和真实远程凭据。

## Task 3 周报、案例和基准对比

负责 `benchmarks.ts`、`reviews.ts`、`improvement-api.ts`、`benchmark-runner.ts` 与测试。消费 EventStore/records。输出 weekly/cases/runs/compare/decisions API、每周快照调度与显式基准 CLI。
- [x] 测试周界/时区、报告修订、fixture 人工确认与哈希、配对条件、重复试验和环境失败；用手算值。
- [x] `bun test test/improvement.test.ts` 观察失败。
- [x] 实现完整记录与匹配对照，runner 只在显式授权 CLI 中执行本地脚本，不在 HTTP 自动执行。
- [x] 测试通过；保留样本数/缺失/不确定性，不自动推广候选。

## Task 4 本地网站与整体集成

负责 `web/`、server 路由、兼容入口、scheduler、项目文档与验收。消费以上全部 API。
- [x] 先测试 shell/静态路由/鉴权/持久化真实 HTTP 行为；运行确认失败。
- [x] 实现中文观测工作台：左侧导航、筛选、指标口径、明细表、详情抽屉、关联/备注/配置/周报/案例结果导入及决策表单。
- [x] 保留 `/legacy`，`/report` 与 `/` 使用新版。静态 CSP、外链协议、textContent、可访问性与窄屏适配。
- [x] 启动独立测试端口和 fixture DB；浏览器验证全部核心用户流程，修复观察到的问题。
- [x] `env -u FPG_TELEMETRY_ENDPOINT bun test`；独立 review；记录真实数据/远端服务尚未验证的边界。

## 执行记录

- 初始 52 tests，51 pass/1 fail：继承 `FPG_TELEMETRY_ENDPOINT=127.0.0.1` 与安装器测试预期 localhost 冲突；隔离变量复验，不修改业务行为迎合测试。

- 实现后独立审查发现5项P2：关联替换、增量CI关联、周报task_refs、检查名唯一、配置ID冻结；已全部修复并补回归。
- UI浏览器验证发现通用记录类型遗漏和select默认值被清空；已修复并复验周报/案例/结果导入/对比/决策。
- 真实旧库只读复制1,911条事件到临时QA库，演示项目独立标记。原库/实际运行collector未改。
- 验证限制：浏览器当前无viewport调整能力，检查桌面视觉和响应式CSS规则；未声称通过真实窄屏设备实测。远端适配器用HTTP fixture，尚未连真实私有GitLab/GitHub。Podman/NAS未部署。
- 最终验证114 pass / 0 fail / 515 assertions；独立复核5项全部ADDRESSED，验收证据保存在evidence/。临时QA服务已停止，原collector保持不变。
