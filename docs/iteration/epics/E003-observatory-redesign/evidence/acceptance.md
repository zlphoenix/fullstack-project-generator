# E003 验收记录

实现分支 `codex/observatory-redesign`，基线 `f57a721`。本阶段为本地 Bun/SQLite 实现，无云发布、无容器部署、无生产数据写入。

- 新版 `/report`、静态资源 CSP、token鉴权、真实HTTP持久化重启、坏JSON、旧接口兼容测试。
- 独立测试库 `/tmp/fpg-observatory-qa.db`：只读复制原库1,911条事件；`qa-fixture`演示项目另行创建，不作为真实分析结论。
- 浏览器实际完成：项目选择、配置保存；任务层级/详情；历史事件分页；周报详情/前周/四周基线/候选；事实/假设/行动保存后重开；人工确认脱敏案例；旧版与候选试验导入；相同案例对比正确显示1回归；从比较记录继续观察决策并在列表重开。
- 浏览器错误复现并修复：`review_note`不在safeKinds导致详情400；select默认选项被空字符串覆盖导致tag为空；明确aria-label避免隐藏列复选框与表单同名。
- 已核实当前项目旧事件缺少Task计划与回合，因此显示未知/无计划，不猜测进度。其他真实历史项目可查询分页。
- 截图 [overview.png](overview.png) 为明确标注的QA演示项目。

独立审查5项P2均有回归覆盖：人工替换关联移除旧任务；增量CI保留历史SHA关联；周报支持完整task_refs且共享消耗不重复；案例/结果检查名唯一；project/config_id冻结快照，历史混合配置仅诊断。源文档当前链接按多仓库匹配分支。

边界：历史回合版本缺失保留未知；当前保留期限仅存配置、不自动清理；旧兼容读取仍沿用原行为。基准runner是本地目录/环境隔离，不是OS沙箱。真实远程凭据和容器/窄屏设备未实测；浏览器能力不提供调整viewport。

最终自动验证：`cd telemetry && env -u FPG_TELEMETRY_ENDPOINT bun test` → **114 pass / 0 fail / 515 assertions**。另通过 `node --check telemetry/web/app.js`、三个变更hook的 `bash -n`、`git diff --check`。

独立复核结论见 [review.md](review.md) 与 [re-review.md](re-review.md)：5项均 ADDRESSED，无新增P1/P2。额外修复无仓库配置空轮询产生无效历史的问题；只使用本地仓库时后台不反复轮询。CLI失败上传完整结果保存在本地并可重传，不降级模型。
