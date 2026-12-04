# E003 FPG 研发观测与持续改进设计

用户已于 2026-10-28 在对话确认设计与实现。本文固化口径；既有 E002 属历史实现，本设计是新版契约。

## 产品与边界

本地自托管 Bun + SQLite + 原生 HTML/CSS/JS（零外部运行依赖），由 Sites 技能指导网站设计和本地预览，不创建云端 Site。不依赖开发机绝对路径提供页面功能；数据库和证据集中于 FPG 可配置数据目录，兼顾 Podman/macOS/NAS。GitLab/自建 GitLab 优先，其次 GitHub、本地 Git。一个项目多个仓库，凭据只使用环境变量引用、不在配置/响应/日志暴露。

入口为交付总览、项目与任务、计划变更、执行追溯、代码与质量、每周回顾、案例与基准、变更决策、数据诊断、项目设置。所有真实数据驱动，无数据时明确空态。页面可筛选、分页、排序、导出、自选列、保存查询和 URL 恢复。保留旧 /stats 兼容；旧看板放 /legacy，/report 和 / 使用新版。

## 口径

- plan.md 是状态真源；仅“已完成”计完成率，“已验证”独立显示。代码合并/CI 成功不自动修改计划。统计分子分母与证据异常。
- 最新计划、初始基线、用户明确批准基线及历次修订均保留；预算按区间比较。计划快照按源版本保存，关联 git commit/路径/行号，保留当前链接和固定版本链接。
- 变更正常发生：保留名称/范围/AC/状态/依赖/预算/日期前后差异、新增/删除、显式拆分合并关系；原因文档为主，网站追加标签备注有来源与修订记录。缺失原因不推测。
- 事件、任务、MR 和 CI 多对多关联用项目/E/S/T 完整键；只认显式标识及人工关联。无关联记录待关联；项目消耗去重，无法分配的消耗留父级。
- Token 以回合增量为准，无回合增量不把累计当增量；输入/输出/cache 只有可证明增量才可累加。模型/Skill/宿主/工具/配置版本按运行快照保存，未知显示未知。
- 交付历时与实测执行/等待、估算活跃时间区分。自然时间不冒充人工工时。费用仅在用量及价格版本完整时估算。
- 质量优先于消耗。核心为固定案例验证成功率、可比任务交付 p50/p90、同批全部尝试消耗/成功数。真实项目首次 AC 与固定评估分开。环境/网络/429/评分错误与业务失败分开，重试成本保留，不降级模型。
- 所有指标保留样本量、单位、定义、覆盖率、版本。小样本不推导因果；混合版本不强行归因。DORA 部署指标无生产证据则不可得，不用任务重开率替代。

## 数据与同步

SQLite 事件表继续保存遥测，新版 observatory_records 及 append-only revisions 保存项目、证据、关联、备注、保存查询、周报、案例、评估、决策与同步历史。证据采用内容哈希；日常不采代码/PII，只存选定文档和结构化测试证据。人工选入案例后允许最小 fixture/输入/验证脚本，记录来源、哈希及脱敏确认，不自动归档全仓、完整日志及二进制产物。可配置保留期限，基线/周报引用证据不得隐式清除。

开发机 hook 主动上报及离线缓冲；GitLab/GitHub 按项目配置增量轮询，提供手动同步、分页、重试和状态。token 引用从服务环境读取；网络错误/429重试原请求，不换模型。同步失败不推进成功游标。远程 collector 不读取开发机路径；本地 Git 由开发机 CLI 采集后上报。选定文档路径通过 Git 读取并形成证据快照。初次补采范围可配置。

## 持续改进

周报以项目时区周为窗口，保存截止时间、查询条件、指标版本与前期可比摘要。迟到数据生成新版本；每周自动生成数据快照，事实/假设/行动分别保存，默认无外部通知。案例建议涵盖失败、长尾、成功、对照；人工确认后加入基准。

案例包包含 source commit、题目、起始环境、输入、必要输出、硬约束、验证脚本及版本、预算、标签与脱敏确认。不自动执行上传的任意脚本。基准运行由显式 CLI 在隔离目录启动，同批冻结案例、重复试验、旧/候选配置配对；独立留出集不向被测模型暴露答案/评分器。记录 runner/模型/工具/Skill/环境/评分器快照。可导入外部 harness 结果。确定性检查优先，模型评分要固定版本并人工校准。

对比逐案展示旧成功→新失败、新成功→旧失败、未配对/超时/环境失败、样本量与重复一致性；只比较相同 case revision/dataset/grader/environment/budget 的试验，混杂因素明确提示。决策为继续观察/采用/调整/回退，附证据、理由、关联改进行动，人工记录，不自动变更生产配置。

## 接口与文件边界

- `observatory-store.ts`: `ObservatoryStore(path)`，`put(kind,id,project_id,data)` 返回 `RecordEntry`；`get(kind,id)`；`list(kind,project?)`；`history(kind,id)`；`close()`。RecordEntry `{kind,id,project_id,revision,created_at,updated_at,data}`；写入同内容可幂等，不丢历史。
- `insights.ts`: 纯函数聚合最新/初始计划、变更、任务与事件查询、可信度。事件源由 EventStore 提供。
- `observatory-api.ts`: `createObservatoryHandler(events, records, token)` 返回异步 `(Request)=>Response|null`。处理 `/api/observatory/overview|tasks|events|plans|changes|projects|records|history`。受保护部署所有读写需 bearer；无 token 为本地单用户模式。拒绝无效 JSON/字段，避免异常使服务退出。
- `integrations.ts`: `syncProject(records,projectId,options?)`；`createIntegrationHandler(records,token)`，`/api/observatory/sync`；scheduler 启动后返回 stop。项目 data 使用 `{name,timezone,repositories:[{id,provider:'gitlab'|'github'|'local',base_url,repository,default_branch,token_env,document_paths:[],local_path?}],sync_interval_minutes,history_days,retention_days}`。归档实体存 `kind='artifact'`，data `{repository_id,type,external_id,title,state,url,commit,task_refs,source, ...}`。
- `benchmarks.ts`/`reviews.ts`: `createImprovementHandler(events,records,token)` 处理 `/api/observatory/weekly|cases|runs|compare|decisions`；scheduler 返回 stop。
- `web/`: HTML/CSS/JS 三文件静态网站，同源 fetch；shell 不把服务端数据插入脚本。CSP 仅同源，输出使用 textContent，外链限制 http(s)。
- `collect.ts`: 显式 CLI 从用户选定 Git repo 采元数据/白名单文档，通过标准事件/record API 上报。hooks 保持 shell+curl、永不阻断宿主。

## 验收

1. 现有 SQLite 可直接打开，事件/actors/prefs 不丢；旧接口继续通过原测试。
2. 两个计划版本产生可追溯字段差异；预算/状态不误判；删除/重名/相同短 ID 跨 Sprint 不串。
3. 实际事件查询筛选、导出、任务→事件→MR/CI/文档证据链可用；未知不记 0；多任务不重复计总量。
4. 本地 HTTP GitLab/GitHub fixture 模拟分页、429、失败重试和增量同步；真实 git 临时仓库验证采集。无授权真实仓库凭据不冒充真实连通验收。
5. 周报可生成/留历史，案例需人工确认，结果可导入并配对对比，校验版本不一致和缺失结果，决策与备注持久化。
6. 浏览器验证导航/筛选/详情/配置/保存查询/周报/案例与结果导入，截图留 evidence；全量 bun test。

## 一手研究依据

- OpenAI Skill evals: https://developers.openai.com/blog/eval-skills
- Anthropic evals: https://www.anthropic.com/research/demystifying-evals-for-ai-agents
- Google behavioral evals: https://developers.googleblog.com/the-anatomy-of-harness-engineering-how-to-evaluate-iterate-and-guard-ai-coding-agents/
- Anthropic tool evaluation: https://www.anthropic.com/research/writing-tools-for-agents
- DORA: https://dora.dev/guides/dora-metrics/
- Microsoft SPACE: https://www.microsoft.com/en-us/research/publication/the-space-of-developer-productivity-theres-more-to-it-than-you-think/
