# Independent observatory review

Spec compliance: changes substantially implement the approved local observatory, but important correctness gaps remain. Quality verdict: request changes before completion. Read current backend sources and approved design, and ran two isolated probes (not unchanged test suite).

## P2 — Manual correction cannot remove an incorrect imported association

`telemetry/src/insights.ts:345–356`: artifacts match their original `data.task_refs` OR any manual link. If an imported MR links T001 and the user corrects it to T002, the MR remains attached to T001 as well. This contradicts the UI's “补充 / 纠正任务关联” and pollutes evidence/CI warnings after correction. Resolve effective links per artifact first: if a current manual replacement exists, use it instead of original refs. Preserve original refs in record/history for traceability. Add a regression covering old-task removal and new-task inclusion.

## P2 — Incremental CI refresh loses previously established MR associations

`telemetry/src/integrations.ts:68–77`: `refsByCommit` is populated only from MRs/commits changed since the current cursor. A later GitLab pipeline/job update or GitHub run refresh for an older commit can arrive without the unchanged MR/commit in that batch. The refreshed artifact then saves empty refs over its previously linked refs (`syncProject` line 108). Repro: sync MR “p/E001/S001/T001”, commit SHA a, running pipeline; next sync returns no MR/commit and the same now-successful pipeline SHA a with branch “main”; its task_refs becomes []. Seed association lookup from retained artifacts or fetch explicit parent context, and test two successive syncs.

## P2 — Weekly metrics ignore valid explicit task_refs

`telemetry/src/reviews.ts:27–28,48–53`: weekly task identity is constructed only from `attrs.epic/sprint/task/story`, unlike the main insights path which supports complete `attrs.task_refs`. A valid event with `{task_refs:['p/E001/S001/T001']}` is marked unassigned; story_complete with that same explicit ref contributes zero completed tasks and no cohort cost. Probe confirmed completed=0, attribution known=0/1. Reuse the shared validated ref resolver; exactly-one refs can form task cohorts, shared refs must stay unallocated. Keep legacy Story handling explicit.

## P2 — Duplicate necessary-check names allow missing check evidence to pass

`telemetry/src/benchmarks.ts:58` accepts duplicate check names; `telemetry/src/improvement-api.ts:55` checks evidence only by name. Case checks [{name:'required',command:['true']},{name:'required',command:['false']}] are accepted, and imported pass with a single `{name:'required',passed:true}` satisfies both. Probe confirmed acceptance. Enforce unique check names when freezing cases (and reject contradictory duplicate run results), or use stable check IDs for evidence matching.

## P2 — Runtime config IDs are mutable despite frozen comparison contract

`telemetry/src/improvement-api.ts:46–55`: multiple trials with the same config_id can contain different config snapshots. Comparison emits a warning but still aggregates/pairs them under a single baseline/candidate label. Approved guide explicitly says modified fixed configuration becomes a new configuration. Repro: import old trial1 with config.model A, old trial2 with model B, candidate trials with model C; headline old rate blends A/B. Reject subsequent imports that change a project/config_id snapshot, requiring a new config_id. Existing imported mixed data can remain diagnostic-only.

Known root-owned pending fixes (not duplicated as findings): safeKinds review_note/sync_run/state; task filter; source repository default branch selection; runner output durability/retries.
