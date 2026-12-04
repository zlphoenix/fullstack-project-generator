# telemetry — 集中式遥测管线

让这套 Skill 分发给所有成员后**使用即产生度量数据、统一收集**，用于组织级分析与运营报表。
技术栈：**Bun/TypeScript + shell**，零外部依赖（Bun 内置 SQLite 与 HTTP）。

```
emit.sh (各成员本机, shell+curl)  ──POST events──▶  collector (Bun HTTP + SQLite)  ──▶  report (Bun → md/json/html)
        │ 离线时本地缓冲，恢复后补传
```

## 组成

| 路径 | 作用 |
|---|---|
| `schema.md` | 事件 schema（兼容 v1/v2）定义 |
| `emit.sh` | 埋点客户端，被各 SKILL.md 调用；跨 Claude/Codex；离线缓冲 |
| `src/server.ts` | 中心收集器（`bun run collector`） |
| `src/report.ts` | 报表生成（`bun run report`） |
| `src/metrics.ts` | 指标聚合（纯函数，被 report 与 collector 复用） |
| `src/store.ts` / `src/schema.ts` | SQLite 存储 / 事件类型与校验 |
| `test/` | `bun test` 单元测试 |

## 快速开始

### 1) 起一个收集器（团队自托管或本地）

```bash
cd telemetry
FPG_TELEMETRY_PORT=10000 \
FPG_TELEMETRY_DB=./data/events.db \
FPG_TELEMETRY_TOKEN=optional-secret \
bun run collector
```

健康检查：`curl http://localhost:10000/health` → `{"status":"ok","events":N}`

### 2) 让成员上报（配置环境变量）

在每位成员的 shell profile 或工具配置中：

```bash
export FPG_HOME="/path/to/fullstack-project-generator"   # 由 scripts/install.sh 自动设置
export FPG_TELEMETRY_ENDPOINT="https://telemetry.example.com"  # 团队收集器地址
export FPG_TELEMETRY_TOKEN="optional-secret"             # 若收集器开启鉴权
export FPG_ACTOR_ROLE="dev"      # dev|product|qa|ops|pm
export FPG_TOOL="claude"         # claude|codex（install.sh 按工具分别写入）
# 关闭埋点：export FPG_TELEMETRY_DISABLED=1
```

各 SKILL.md 会在关键时机自动调用 `emit.sh`（best-effort，绝不阻断开发）。

### 3) 看结果（原看板兼容说明）

**原统计看板**（浏览器）：`http://localhost:10000/legacy[?project=my-app][&actor=<actor_id>]`

`/legacy` 不是离线静态文件；collector 每次收到请求都会从 SQLite 读取事件并即时调用 `buildStats()` 聚合。新增事件或 `plan_sync` 后刷新浏览器即可看到；只有修改了 collector/dashboard 代码或换了 `.env` 启动配置，才需要重启 collector。

看板读取 `GET /stats`，展示项目 → Epic → Sprint → Task 下钻、计划/实际/偏差、状态疑似过期徽标、并行甘特（时/天/周）、Agent/Skill/Tool 三维度、开发者维度，以及按 `actor_id` 持久化的关注项目/视角。

说明：
- 下钻里的 E/S/T 名称优先来自 `plan-sync.sh` 解析到的 plan；若只有历史 instrumentation 归因而没有 plan 快照，名称为空，不用 ID 猜。
- `.fpg/current-task` 可选写 `epic_name` / `sprint_name` / `task_name`，用于无 plan 快照时补充明确记录过的中文短名。
- 项目元数据会记录到 `/stats.projects[].meta.root_dir`；`.fpg/current-task` 可选写 `epic_path` / `sprint_path` / `task_path`（相对项目根目录），无 plan 快照时来源列可据此生成本地文件链接。
- 计划列 `0 / —` 表示该节点没有匹配到计划估算基线；运行对应项目的 `plan-sync.sh` 后才会出现计划值。
- 状态旁的“⚠ 状态疑似过期”表示有实测活动但 plan 状态仍是未开始/空，或父子状态不一致；看板只提示，不自动改 plan。
- Tool 维度的“未调用 MCP”对应 `/stats` JSON 里的键 `"无"`，表示该 turn 没记录到 MCP 工具调用。
- 开发者数量按 `actor_id` 去重；同一个人如果用了不同 `FPG_ACTOR_ID`，会显示为多个开发者。

### 4) 重启 collector 并打开新版看板

如果已有旧 collector 在运行，先停止它：

```bash
# 前台运行时：在 collector 终端按 Ctrl+C

# 后台运行时：查端口并停止对应 PID
lsof -nP -iTCP:10000 -sTCP:LISTEN
kill <PID>
```

重新启动：

```bash
cd telemetry
cp .env.example .env
# 编辑 .env：FPG_TELEMETRY_PORT / FPG_TELEMETRY_DB / FPG_TELEMETRY_TOKEN
bun run collector:restart
```

也可以使用短命令：

```bash
cd telemetry
bun run restart          # 等同 collector:restart
bun run collector:status
bun run collector:config # 打印当前默认配置，token 只显示是否已设置
```

如需让新版看板出现计划侧 E/S/T 树，先在仓库根同步 plan：

```bash
cd /path/to/fullstack-project-generator
bash telemetry/plan-sync.sh \
  --epic-dir docs/iteration/epics/E002-metrics-refinement \
  --project fullstack-project-generator \
  --endpoint http://localhost:10000
```

打开看板：

```bash
open "http://localhost:10000/report?actor=${USER}"
# 或限定项目
open "http://localhost:10000/report?project=fullstack-project-generator&actor=${USER}"
```

排查时可直接看 JSON：

```bash
curl "http://localhost:10000/stats?actor=${USER}"
curl "http://localhost:10000/api/prefs?actor=${USER}"
```

命令行报表：

```bash
cd telemetry
bun run report --db ./data/events.db --format md                 # Markdown 到 stdout
bun run report --db ./data/events.db --format html --out report.html  # 同看板的 HTML
bun run report --db ./data/events.db --project my-app --format json
```

也可直接查收集器即时指标：`curl http://localhost:10000/stats`

> token/耗时为**真实测量值**，由工具 hook 自动采集（见 [hooks/README.md](hooks/README.md)），模型不自报。

## API

- `GET /health` → `{status, events}`
- `GET /report?project=<id>&actor=<id>` → 新版统计看板（HTML）
- `GET /stats?project=<id>&actor=<id>` → 看板数据源 JSON（计划/实际 join、甘特、漂移、维度、开发者）
- `GET /api/actors` → actor 列表
- `PUT /api/actors/:id` → 更新显示名/角色（若设置 token 需 Bearer）
- `GET /api/prefs?actor=<id>` → 关注项目/视角偏好
- `PUT /api/prefs?actor=<id>` → 保存关注项目/视角（若设置 token 需 Bearer）
- `POST /events`（单条或数组）→ `{accepted, rejected}`；若设置了 `FPG_TELEMETRY_TOKEN` 需带 `Authorization: Bearer <token>`

## 隐私

只采集**流程元数据**（阶段、Story 状态、时长、角色），**不采集代码内容或 PII**。
`actor_id` 建议传入哈希后的不透明标识；可用 `FPG_TELEMETRY_DISABLED=1` 完全关闭。

## 部署建议

- 收集器是无状态 HTTP + 单文件 SQLite，可用 systemd / Docker / 任意 PaaS 托管；放在内网即可。
- 大规模可把 SQLite 换为外部数据库（`store.ts` 是唯一需要改的边界）。
- 报表可定时（cron）生成并发布到团队看板。

## 研发观测工作台（ADR-021）

`/` 与 `/report` 现在提供中文观测工作台；原统计看板保留在 `/legacy`，旧 `/stats`、身份及偏好接口保持兼容。新版以 `/api/observatory/*` 为数据接口，配置了 `FPG_TELEMETRY_TOKEN` 时读写均需 Bearer Token；页面右上角输入凭据，仅在当前页面内存保留。旧兼容读取入口仍沿用原访问行为，服务默认仅监听 `127.0.0.1`。

页面包含交付总览、项目/Epic/Sprint/Task、计划变更、执行回合、代码与质量、每周回顾、案例基准、决策、数据诊断和项目设置。日期范围筛选按 **UTC 自然日**，结束日期包含当日；周报单独按项目 IANA 时区计算周一至周一，保留 DST 周界。各表支持列选择、分页、导出，查询可保存到 FPG 并通过无凭据 URL 分享。导出逐页读取当前筛选结果；并发写入时不承诺同一数据库快照。

事件沿用 `FPG_TELEMETRY_DB`。项目配置、证据、周报、案例和决策保存在独立 `observatory_*` 表；可设置 `FPG_OBSERVATORY_DB=/absolute/path/observatory.db` 分开存放。更新与修订同时保存，SQLite 启用 WAL；备份时使用 SQLite 一致性备份或停服后复制数据库及 WAL，不能只复制正在写入的主文件。自定义数据库的父目录需存在。

### 项目接入

项目设置中配置稳定 `project_id`、时区和多个仓库。示例：

```json
{
  "name": "FPG",
  "timezone": "Asia/Shanghai",
  "repositories": [{
    "id": "main",
    "provider": "gitlab",
    "base_url": "https://gitlab.example.com",
    "repository": "group/project",
    "default_branch": "main",
    "token_env": "FPG_GITLAB_TOKEN",
    "document_paths": ["docs/PRD.md", "docs/iteration/plan.md"]
  }],
  "sync_interval_minutes": 15,
  "history_days": 90,
  "retention_days": 0
}
```

凭据在运行服务的环境变量中设置，配置只保存变量名。支持 GitLab（含自建）、GitHub 与开发机本地 Git；远端接入只读。轮询、手动同步及开发机推送均可用；只有成功批次推进游标，失败保留同步历史。`retention_days` 当前仅保存目标策略，**尚不自动删除**证据和修订。

本地 Git 在开发机执行，无需把源码挂载到 NAS：

```bash
bun run src/collect.ts --project my-project --repository main \
  --path /absolute/project/path --document docs/PRD.md \
  --endpoint http://localhost:10000 --token-env FPG_TELEMETRY_TOKEN
```

计划仍通过现有 `plan-sync.sh` 上报；Git 同步用于核验，永不自动修改计划状态。外部关联仅接受明确 `project/E001/S001/T001`，可在网站补充关联和原因。共享回合不重复摊给多个 Task。

### 每周复盘与基准

每周生成上一个完整周的报告，也可手动生成或修订指定周；事实、原因假设和行动分开记录。对比前周、近四周基线、覆盖率和配置构成，再选取失败、成功、边界、长尾等典型案例。案例必须人工确认脱敏及可重现，最小文本 fixture 是常规遥测不收代码规则的明确例外。

网站只保存/导入运行结果；执行受信任案例需显式运行本地 CLI：

```bash
bun run src/benchmark-runner.ts --help
```

CLI 的输入格式和参数以该命令输出为准。被测命令在独立工作目录运行，检查命令保留在 runner 进程内、不主动写入 Agent 工作目录，清除继承凭据；这是目录与进程环境隔离，**不是操作系统安全沙箱**。只执行已审查的本地命令。结果导入时固定案例修订、数据集、评分器、环境、预算及配置版本，必要检查全部通过才记录 pass；对比保留样本量、未配对结果、环境/评分器错误与未知成本。采用、调整、回退或继续观察由人工记录，不自动推广。

指标与公开研究依据见 [研发观测与持续改进](../docs/32-研发观测与持续改进.md)，实现设计与验收见 [E003](../docs/iteration/epics/E003-observatory-redesign/design.md)。本阶段验证本地 Bun/SQLite；Podman/macOS/NAS 部署是后续工作，容器中需配置监听地址、数据持久卷及凭据环境。
