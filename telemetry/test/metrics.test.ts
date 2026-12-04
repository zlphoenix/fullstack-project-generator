import { expect, test, describe } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSourceUrl,
  buildStats,
  computeMetrics,
  computeStatusDrift,
  criticalPath,
  githubSlug,
} from "../src/metrics.ts";
import { renderStatsDashboard } from "../src/dashboard.ts";
import { createTelemetryHandler } from "../src/server.ts";
import { validateEvent } from "../src/schema.ts";
import { EventStore } from "../src/store.ts";
import type { TelemetryEvent } from "../src/schema.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const TELEMETRY_DIR = dirname(TEST_DIR);
const REPO_DIR = dirname(TELEMETRY_DIR);

function ev(partial: Partial<TelemetryEvent>): TelemetryEvent {
  return {
    schema_version: 1,
    event_id: crypto.randomUUID(),
    ts: "2026-05-30T00:00:00Z",
    actor_role: "dev",
    actor_id: "anonymous",
    tool: "claude",
    project_id: "demo",
    milestone: "",
    skill: "",
    phase: "",
    event_type: "skill_start",
    outcome: null,
    attrs: {},
    ...partial,
  };
}

describe("validateEvent", () => {
  test("接收合法事件并补齐缺省", () => {
    const v = validateEvent({ event_type: "story_complete", project_id: "p1" });
    expect(v.ok).toBe(true);
    expect(v.event?.actor_role).toBe("unknown");
    expect(v.event?.tool).toBe("unknown");
    expect(v.event?.event_id).toBeTruthy();
  });
  test("拒绝缺 project_id", () => {
    expect(validateEvent({ event_type: "story_complete" }).ok).toBe(false);
  });
  test("拒绝未知 event_type", () => {
    expect(validateEvent({ event_type: "nope", project_id: "p" }).ok).toBe(false);
  });
  test("非对象输入被拒绝", () => {
    expect(validateEvent("x").ok).toBe(false);
  });
  test("接受工具 hook 事件类型", () => {
    expect(validateEvent({ event_type: "turn_complete", project_id: "p" }).ok).toBe(true);
    expect(validateEvent({ event_type: "session_start", project_id: "p" }).ok).toBe(true);
  });

  test("接受合法 plan_sync 并补齐 node 缺省字段", () => {
    const v = validateEvent({
      schema_version: 2,
      event_type: "plan_sync",
      project_id: "p",
      attrs: {
        plan: {
          root: "E002",
          generated_at: "2026-06-14T00:00:00.000Z",
          nodes: [{ level: "T", id: "T001", parent: "S001", name: "schema store" }],
        },
      },
    });

    expect(v.ok).toBe(true);
    const plan = v.event?.attrs.plan as { nodes: Record<string, unknown>[] };
    expect(v.event?.schema_version).toBe(2);
    expect(plan.nodes[0].deps).toEqual([]);
    expect(plan.nodes[0].estimate_tokens).toEqual([0, 0]);
    expect(plan.nodes[0].estimate_hours).toBeNull();
    expect(plan.nodes[0].status).toBe("未开始");
    expect(plan.nodes[0].category).toBe("");
    expect(plan.nodes[0].source).toEqual({
      repo_url: "",
      commit: "",
      path: "",
      heading: "",
      line: 0,
      abs_path: "",
    });
  });

  test("拒绝缺 root 或 nodes 的 plan_sync", () => {
    expect(
      validateEvent({ event_type: "plan_sync", project_id: "p", attrs: { plan: { nodes: [] } } }).ok,
    ).toBe(false);
    expect(
      validateEvent({ event_type: "plan_sync", project_id: "p", attrs: { plan: { root: "E002" } } }).ok,
    ).toBe(false);
  });

  test("plan_sync 丢弃坏 node 并保留好 node", () => {
    const v = validateEvent({
      event_type: "plan_sync",
      project_id: "p",
      attrs: {
        plan: {
          root: "E002",
          generated_at: "2026-06-14T00:00:00.000Z",
          nodes: [
            { level: "T" },
            { id: "T000" },
            { level: "T", id: "T001", parent: "S001", deps: "T000" },
          ],
        },
      },
    });

    expect(v.ok).toBe(true);
    const plan = v.event?.attrs.plan as { nodes: Record<string, unknown>[] };
    expect(plan.nodes.map((node) => node.id)).toEqual(["T001"]);
    expect(plan.nodes[0].deps).toEqual([]);
  });
});

describe("computeMetrics", () => {
  test("返工率 = reopen / complete", () => {
    const events = [
      ev({ event_type: "story_complete", attrs: { story: "US-1" } }),
      ev({ event_type: "story_complete", attrs: { story: "US-2" } }),
      ev({ event_type: "story_reopen", attrs: { story: "US-1" } }),
    ];
    const m = computeMetrics(events);
    expect(m.story_completed).toBe(2);
    expect(m.rework_count).toBe(1);
    expect(m.rework_rate).toBe(0.5);
  });

  test("阶段周期时间按 phase 配对", () => {
    const events = [
      ev({ event_type: "phase_enter", phase: "architecture", ts: "2026-05-30T00:00:00Z" }),
      ev({ event_type: "phase_complete", phase: "architecture", ts: "2026-05-30T02:00:00Z" }),
    ];
    const m = computeMetrics(events);
    expect(m.phase_cycle_time.architecture.count).toBe(1);
    expect(m.phase_cycle_time.architecture.avg_hours).toBe(2);
  });

  test("Story 交付时长 start→complete", () => {
    const events = [
      ev({ event_type: "story_start", attrs: { story: "US-9" }, ts: "2026-05-30T00:00:00Z" }),
      ev({ event_type: "story_complete", attrs: { story: "US-9" }, ts: "2026-05-30T03:00:00Z" }),
    ];
    const m = computeMetrics(events);
    expect(m.story_lead_time.count).toBe(1);
    expect(m.story_lead_time.avg_hours).toBe(3);
  });

  test("AC 通过率仅统计 kind=ac", () => {
    const events = [
      ev({ event_type: "verification", outcome: "ok", attrs: { kind: "ac" } }),
      ev({ event_type: "verification", outcome: "fail", attrs: { kind: "ac" } }),
      ev({ event_type: "verification", outcome: "ok", attrs: { kind: "compile" } }),
    ];
    const m = computeMetrics(events);
    expect(m.ac_total).toBe(2);
    expect(m.ac_pass_rate).toBe(0.5);
  });

  test("空输入安全", () => {
    const m = computeMetrics([]);
    expect(m.total_events).toBe(0);
    expect(m.rework_rate).toBe(0);
    expect(m.ac_pass_rate).toBeNull();
  });

  test("按里程碑分布", () => {
    const events = [
      ev({ event_type: "skill_start", milestone: "M1" }),
      ev({ event_type: "skill_start", milestone: "M1" }),
      ev({ event_type: "skill_start", milestone: "M2" }),
      ev({ event_type: "skill_start", milestone: "" }),
    ];
    const m = computeMetrics(events);
    expect(m.by_milestone["M1"]).toBe(2);
    expect(m.by_milestone["M2"]).toBe(1);
    expect(m.by_milestone["(none)"]).toBe(1);
  });
  test("token 用量按 phase/skill/task 聚合（取 turn_total_tokens 增量）", () => {
    const usage = (turn: number, total: number) => ({
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: total, turn_total_tokens: turn },
    });
    const events = [
      ev({
        event_type: "turn_complete", phase: "sprint_develop", skill: "sprint-develop",
        attrs: { ...usage(400, 400), epic: "E001", sprint: "S001", task: "T001", session_id: "s1" },
        ts: "2026-06-10T00:00:00Z",
      }),
      ev({
        event_type: "turn_complete", phase: "sprint_develop", skill: "sprint-develop",
        attrs: { ...usage(600, 1000), epic: "E001", sprint: "S001", task: "T001", session_id: "s1" },
        ts: "2026-06-10T00:10:00Z",
      }),
      ev({
        event_type: "turn_complete", phase: "qa", skill: "project-qa",
        attrs: { ...usage(300, 300), session_id: "s2" },
        ts: "2026-06-10T01:00:00Z",
      }),
      // 无 usage 的 turn 不计 token，但计入回合数
      ev({ event_type: "turn_complete", phase: "qa", attrs: { session_id: "s2" }, ts: "2026-06-10T01:05:00Z" }),
    ];
    const m = computeMetrics(events);
    expect(m.turns).toBe(4);
    expect(m.tokens_total).toBe(1300);
    expect(m.tokens_by_phase["sprint_develop"].total_tokens).toBe(1000);
    expect(m.tokens_by_phase["sprint_develop"].turns).toBe(2);
    expect(m.tokens_by_skill["project-qa"].total_tokens).toBe(300);
    expect(m.tokens_by_task["E001/S001/T001"].total_tokens).toBe(1000);
    expect(m.tokens_by_task["E001/S001/T001"].turns).toBe(2);
  });

  test("E/S/T 归因与 token 解耦：无 usage 的归因回合仍计入（turns 增、token 记 0）", () => {
    const events = [
      // 有标记、无 usage（如当前 Claude Code 会话）
      ev({ event_type: "turn_complete", attrs: { epic: "E007", sprint: "S001", task: "T001", session_id: "c1" } }),
      ev({ event_type: "turn_complete", attrs: { epic: "E007", sprint: "S001", task: "T001", session_id: "c1" } }),
    ];
    const m = computeMetrics(events);
    expect(m.tokens_by_task["E007/S001/T001"].turns).toBe(2);
    expect(m.tokens_by_task["E007/S001/T001"].total_tokens).toBe(0);
    expect(m.tokens_total).toBe(0);
  });

  test("活跃耗时：同 session 相邻 turn 间隔，超 30 分钟剔除", () => {
    const t = (phase: string, sid: string, ts: string) =>
      ev({ event_type: "turn_complete", phase, attrs: { session_id: sid }, ts });
    const events = [
      ev({ event_type: "session_start", attrs: { session_id: "s1" }, ts: "2026-06-10T00:00:00Z" }),
      t("sprint_develop", "s1", "2026-06-10T00:06:00Z"), // 6min（从 session_start 起算）
      t("sprint_develop", "s1", "2026-06-10T00:18:00Z"), // 12min
      t("sprint_develop", "s1", "2026-06-10T02:00:00Z"), // 间隔 >30min → 剔除
      t("qa", "s1", "2026-06-10T02:30:00Z"), // 30min → 计入 qa
    ];
    const m = computeMetrics(events);
    expect(m.sessions).toBe(1);
    expect(m.active_hours_by_phase["sprint_develop"]).toBe(0.3); // 0.1 + 0.2
    expect(m.active_hours_by_phase["qa"]).toBe(0.5);
    expect(m.active_hours_total).toBe(0.8);
  });

  test("skill 命中分布", () => {
    const events = [
      ev({ event_type: "skill_start", skill: "sprint-develop" }),
      ev({ event_type: "turn_complete", skill: "sprint-develop" }),
      ev({ event_type: "skill_start", skill: "project-qa" }),
    ];
    const m = computeMetrics(events);
    expect(m.by_skill["sprint-develop"]).toBe(2);
    expect(m.by_skill["project-qa"]).toBe(1);
  });
});

describe("stats helpers", () => {
  test("githubSlug 保留 CJK，删除括号标点并压空格为连字符", () => {
    expect(githubSlug("Hello World")).toBe("hello-world");
    expect(githubSlug("E002 统计细化（需求实现过程精细化度量）")).toBe(
      "e002-统计细化需求实现过程精细化度量",
    );
    expect(githubSlug("  多   空格 / 标点!  ")).toBe("多-空格-标点");
  });

  test("buildSourceUrl 支持 repo permalink、vscode 兜底与 null", () => {
    expect(
      buildSourceUrl({
        repo_url: "https://github.com/acme/repo",
        commit: "abc123",
        path: "docs/plan.md",
        heading: "E002 统计细化（需求实现过程精细化度量）",
        line: 9,
        abs_path: "/repo/docs/plan.md",
      }),
    ).toBe("https://github.com/acme/repo/blob/abc123/docs/plan.md#e002-统计细化需求实现过程精细化度量");
    expect(
      buildSourceUrl({ repo_url: "", commit: "", path: "", heading: "", line: 12, abs_path: "/tmp/plan.md" }),
    ).toBe("vscode://file//tmp/plan.md:12");
    expect(buildSourceUrl({ repo_url: "", commit: "", path: "", heading: "", line: 0, abs_path: "" })).toBeNull();
  });

  test("criticalPath 线性链、分叉取高权重、无边返空", () => {
    const linear = criticalPath([
      { id: "T001", deps: [], plan: { estimate_tokens: [100, 100] } },
      { id: "T002", deps: ["T001"], plan: { estimate_tokens: [100, 100] } },
      { id: "T003", deps: ["T002"], plan: { estimate_tokens: [100, 100] } },
    ]);
    expect([...linear]).toEqual(["T001", "T002", "T003"]);

    const fork = criticalPath([
      { id: "T001", deps: [], plan: { estimate_tokens: [100, 100] } },
      { id: "T002", deps: ["T001"], plan: { estimate_tokens: [300, 300] } },
      { id: "T003", deps: ["T001"], plan: { estimate_tokens: [100, 100] } },
    ]);
    expect([...fork]).toEqual(["T001", "T002"]);
    expect([...criticalPath([{ id: "T001", deps: [], plan: { estimate_tokens: [0, 0] } }])]).toEqual([]);
  });

  test("computeStatusDrift 覆盖 R1/R2/R3 和无漂移", () => {
    expect(
      computeStatusDrift({ status: "未开始", actual: { turns: 1 }, children: [] }),
    ).toEqual({ drift: true, reason: "有实测活动但状态仍未开始" });
    expect(
      computeStatusDrift({
        status: "执行中",
        actual: { turns: 0 },
        children: [
          { status: "已完成", actual: { turns: 0 }, children: [] },
          { status: "已完成", actual: { turns: 0 }, children: [] },
        ],
      }),
    ).toEqual({ drift: true, reason: "子项均已完成但本级未收口" });
    expect(
      computeStatusDrift({
        status: "已完成",
        actual: { turns: 0 },
        children: [{ status: "执行中", actual: { turns: 0 }, children: [] }],
      }),
    ).toEqual({ drift: true, reason: "本级已收口但有子项未完成" });
    expect(
      computeStatusDrift({ status: "执行中", actual: { turns: 1 }, children: [] }),
    ).toEqual({ drift: false, reason: "" });
  });
});

describe("buildStats", () => {
  test("输出 /stats 契约：树、偏差、dims、开发者、甘特、漂移与无计划降级", () => {
    const plan = {
      root: "E001",
      generated_at: "2026-06-14T00:00:00.000Z",
      nodes: [
        {
          level: "E",
          id: "E001",
          parent: null,
          name: "Epic One",
          category: "Must Deliver",
          status: "执行中",
          deps: [],
          estimate_tokens: [1000, 3000],
          estimate_hours: null,
          source: { repo_url: "https://github.com/acme/repo", commit: "abc", path: "epic.md", heading: "Epic One", line: 1, abs_path: "" },
          planned_start: null,
          planned_end: null,
        },
        {
          level: "S",
          id: "S001",
          parent: "E001",
          name: "Sprint One",
          category: "Must Deliver",
          status: "未开始",
          deps: [],
          estimate_tokens: [1000, 3000],
          estimate_hours: 1,
          source: { repo_url: "", commit: "", path: "", heading: "", line: 8, abs_path: "/tmp/sprint.md" },
          planned_start: "2026-06-10",
          planned_end: "2026-06-11",
        },
        {
          level: "T",
          id: "T001",
          parent: "S001",
          name: "Task One",
          category: "Must Deliver",
          status: "未开始",
          deps: [],
          estimate_tokens: [1000, 3000],
          estimate_hours: 0.5,
          source: { repo_url: "", commit: "", path: "", heading: "", line: 9, abs_path: "/tmp/task.md" },
          planned_start: null,
          planned_end: null,
        },
        {
          level: "T",
          id: "T002",
          parent: "S001",
          name: "Task Two",
          category: "Must Verify",
          status: "已完成",
          deps: ["T001"],
          estimate_tokens: [0, 0],
          estimate_hours: null,
          source: { repo_url: "", commit: "", path: "", heading: "", line: 0, abs_path: "" },
          planned_start: null,
          planned_end: null,
        },
      ],
    };
    const events = [
      ev({
        schema_version: 2,
        event_id: "plan-buildstats",
        event_type: "plan_sync",
        project_id: "p1",
        ts: "2026-06-14T00:00:00.000Z",
        attrs: { plan },
      }),
      ev({ event_type: "session_start", project_id: "p1", actor_id: "dev-a", ts: "2026-06-14T01:00:00.000Z", attrs: { session_id: "s1" } }),
      ev({
        event_type: "turn_complete",
        project_id: "p1",
        actor_id: "dev-a",
        tool: "codex",
        skill: "superpowers:tdd",
        ts: "2026-06-14T01:10:00.000Z",
        attrs: {
          session_id: "s1",
          epic: "E001",
          sprint: "S001",
          task: "T001",
          usage: { turn_total_tokens: 2500 },
          mcp_tools: ["shell"],
        },
      }),
      ev({
        event_type: "turn_complete",
        project_id: "p1",
        actor_id: "dev-a",
        tool: "codex",
        skill: "",
        ts: "2026-06-14T01:20:00.000Z",
        attrs: {
          session_id: "s1",
          epic: "E009",
          sprint: "S001",
          task: "T001",
          usage: { turn_total_tokens: 100 },
        },
      }),
    ];

    const stats = buildStats(events, {
      actors: { resolveName: (id: string) => (id === "dev-a" ? "Dev A" : id) },
      prefs: { actor_id: "dev-a", watched_projects: ["p1"], role_view: "dev" },
      viewer: "dev-a",
    });

    expect(stats.viewer).toEqual({ actor_id: "dev-a", display_name: "Dev A", role_view: "dev", watched_projects: ["p1"] });
    expect(stats.dims.agent.find((kv) => kv.k === "codex")?.tokens).toBe(2600);
    expect(stats.dims.skill.find((kv) => kv.k === "superpowers:tdd")?.tokens).toBe(2500);
    expect(stats.dims.tool.find((kv) => kv.k === "shell")?.tokens).toBe(2500);
    expect(stats.dims.tool.find((kv) => kv.k === "无")?.tokens).toBe(100);
    expect(stats.developers).toEqual([{ actor_id: "dev-a", display_name: "Dev A", tokens: 2600, active_hours: 0.33, tasks_done: 2 }]);

    const p1 = stats.projects.find((project) => project.id === "p1");
    expect(p1?.level).toBe("P");
    const epic = p1?.epics[0];
    const sprint = epic?.children[0];
    const task = sprint?.children.find((node) => node.id === "T001");
    const zeroEstimate = sprint?.children.find((node) => node.id === "T002");
    expect(task?.actual).toEqual({ tokens: 2500, active_hours: 0.17, sessions: 1, turns: 1 });
    expect(task?.deviation).toEqual({ tokens: 500, hours: -0.3 });
    expect(task?.status_drift).toEqual({ drift: true, reason: "有实测活动但状态仍未开始" });
    expect(task?.source_url).toBe("vscode://file//tmp/task.md:9");
    expect(zeroEstimate?.deviation.tokens).toBeNull();
    expect(sprint?.gantt).toMatchObject({ start: "2026-06-10", end: "2026-06-11", status4: "未开始", critical: false });
    expect(zeroEstimate?.gantt.critical).toBe(true);

    const unplannedEpic = p1?.epics.find((node) => node.id === "E009");
    expect(unplannedEpic?.status).toBe("");
    expect(unplannedEpic?.plan).toEqual({ estimate_tokens: [0, 0], estimate_hours: null });
    expect(unplannedEpic?.name).toBe("");
    expect(unplannedEpic?.actual.tokens).toBe(100);
    expect(unplannedEpic?.deviation).toEqual({ tokens: null, hours: null });
    expect(unplannedEpic?.source_url).toBeNull();
  });

  test("历史 hook 将工具名写入 skill 时不混入 Skill 维度", () => {
    const stats = buildStats([
      ev({
        event_type: "turn_complete",
        project_id: "p-skill",
        tool: "codex",
        skill: "codex",
        attrs: { usage: { turn_total_tokens: 100 } },
      }),
      ev({
        event_type: "turn_complete",
        project_id: "p-skill",
        tool: "codex",
        skill: "sprint-develop",
        attrs: { usage: { turn_total_tokens: 200 } },
      }),
    ]);

    expect(stats.dims.agent.find((item) => item.k === "codex")?.tokens).toBe(300);
    expect(stats.dims.skill.find((item) => item.k === "codex")).toBeUndefined();
    expect(stats.dims.skill.find((item) => item.k === "未归因")?.tokens).toBe(100);
    expect(stats.dims.skill.find((item) => item.k === "sprint-develop")?.tokens).toBe(200);
  });

  test("无计划快照时优先使用 current-task 的中文名称，缺失则留空", () => {
    const stats = buildStats([
      ev({
        event_type: "turn_complete",
        project_id: "p-names",
        attrs: {
          epic: "E100",
          sprint: "S001",
          task: "T001",
          epic_name: "统计细化",
          sprint_name: "看板下钻",
          task_name: "修正展示口径",
          usage: { turn_total_tokens: 10 },
        },
      }),
      ev({
        event_type: "turn_complete",
        project_id: "p-names",
        attrs: {
          epic: "E101",
          sprint: "S001",
          task: "T001",
          usage: { turn_total_tokens: 10 },
        },
      }),
    ]);

    const project = stats.projects.find((item) => item.id === "p-names");
    const namedEpic = project?.epics.find((item) => item.id === "E100");
    const unnamedEpic = project?.epics.find((item) => item.id === "E101");

    expect(namedEpic?.name).toBe("统计细化");
    expect(namedEpic?.children[0].name).toBe("看板下钻");
    expect(namedEpic?.children[0].children[0].name).toBe("修正展示口径");
    expect(unnamedEpic?.name).toBe("");
    expect(unnamedEpic?.children[0].name).toBe("");
    expect(unnamedEpic?.children[0].children[0].name).toBe("");
  });

  test("项目元数据携带本地根目录，无计划节点可由相对路径补来源链接", () => {
    const stats = buildStats([
      ev({
        event_type: "turn_complete",
        project_id: "p-source",
        attrs: {
          project_root: "/repo/demo",
          epic: "E100",
          sprint: "S001",
          task: "T001",
          epic_path: "docs/iteration/epics/E100-demo/plan.md",
          sprint_path: "docs/iteration/epics/E100-demo/sprints/S001-demo/plan.md",
          task_path: "docs/iteration/epics/E100-demo/sprints/S001-demo/plan.md",
          usage: { turn_total_tokens: 10 },
        },
      }),
    ]);

    const project = stats.projects[0];
    const epic = project.epics[0];
    const sprint = epic.children[0];
    const task = sprint.children[0];

    expect(project.meta.root_dir).toBe("/repo/demo");
    expect(epic.source_url).toBe("vscode://file//repo/demo/docs/iteration/epics/E100-demo/plan.md:1");
    expect(sprint.source_url).toBe("vscode://file//repo/demo/docs/iteration/epics/E100-demo/sprints/S001-demo/plan.md:1");
    expect(task.source_url).toBe("vscode://file//repo/demo/docs/iteration/epics/E100-demo/sprints/S001-demo/plan.md:1");
  });

  test("父级 sessions 使用真实 session 去重，同一 session 多任务不重复计数", () => {
    const plan = {
      root: "E010",
      generated_at: "2026-06-14T00:00:00.000Z",
      nodes: [
        node("E", "E010", null, "Epic", "执行中", []),
        node("S", "S001", "E010", "Sprint", "执行中", []),
        node("T", "T001", "S001", "Task 1", "执行中", []),
        node("T", "T002", "S001", "Task 2", "执行中", []),
      ],
    };
    const stats = buildStats([
      ev({ schema_version: 2, event_type: "plan_sync", project_id: "p10", attrs: { plan } }),
      ev({ event_type: "session_start", project_id: "p10", ts: "2026-06-14T01:00:00.000Z", attrs: { session_id: "same" } }),
      ev({ event_type: "turn_complete", project_id: "p10", ts: "2026-06-14T01:05:00.000Z", attrs: { session_id: "same", epic: "E010", sprint: "S001", task: "T001", usage: { turn_total_tokens: 10 } } }),
      ev({ event_type: "turn_complete", project_id: "p10", ts: "2026-06-14T01:10:00.000Z", attrs: { session_id: "same", epic: "E010", sprint: "S001", task: "T002", usage: { turn_total_tokens: 20 } } }),
    ]);

    const sprint = stats.projects[0].epics[0].children[0];
    expect(sprint.actual.sessions).toBe(1);
    expect(stats.projects[0].epics[0].actual.sessions).toBe(1);
    expect(stats.projects[0].actual.sessions).toBe(1);
  });

  test("计划已有 Epic 时追加未知 sprint/task 归因，不丢 actual", () => {
    const plan = {
      root: "E020",
      generated_at: "2026-06-14T00:00:00.000Z",
      nodes: [node("E", "E020", null, "Epic", "执行中", [])],
    };
    const stats = buildStats([
      ev({ schema_version: 2, event_type: "plan_sync", project_id: "p20", attrs: { plan } }),
      ev({ event_type: "turn_complete", project_id: "p20", attrs: { session_id: "u1", epic: "E020", sprint: "S999", task: "T999", usage: { turn_total_tokens: 321 } } }),
    ]);

    const epic = stats.projects[0].epics[0];
    const sprint = epic.children.find((item) => item.id === "S999");
    expect(sprint?.children[0].id).toBe("T999");
    expect(sprint?.children[0].actual.tokens).toBe(321);
    expect(epic.actual.tokens).toBe(321);
  });

  test("无计划归因同时展示 Epic/Sprint/Task 直接实测，不只汇总到父级", () => {
    const stats = buildStats([
      ev({
        event_type: "turn_complete",
        project_id: "p-direct",
        ts: "2026-06-14T01:00:00.000Z",
        attrs: { session_id: "s1", epic: "E006", usage: { turn_total_tokens: 100 } },
      }),
      ev({
        event_type: "turn_complete",
        project_id: "p-direct",
        ts: "2026-06-14T01:10:00.000Z",
        attrs: { session_id: "s1", epic: "E006", sprint: "S001", usage: { turn_total_tokens: 10 } },
      }),
      ev({
        event_type: "turn_complete",
        project_id: "p-direct",
        ts: "2026-06-14T01:20:00.000Z",
        attrs: { session_id: "s1", epic: "E006", sprint: "S001", task: "T001", usage: { turn_total_tokens: 1 } },
      }),
    ]);

    const epic = stats.projects[0].epics.find((item) => item.id === "E006");
    const sprint = epic?.children.find((item) => item.id === "S001");
    const task = sprint?.children.find((item) => item.id === "T001");

    expect(epic?.actual.tokens).toBe(111);
    expect(sprint?.actual.tokens).toBe(11);
    expect(task?.actual.tokens).toBe(1);
  });
});

function node(level: "E" | "S" | "T", id: string, parent: string | null, name: string, status: string, deps: string[]) {
  return {
    level,
    id,
    parent,
    name,
    category: "Must Deliver",
    status,
    deps,
    estimate_tokens: [0, 0],
    estimate_hours: null,
    source: { repo_url: "", commit: "", path: "", heading: "", line: 0, abs_path: "" },
    planned_start: null,
    planned_end: null,
  };
}

describe("EventStore", () => {
  test("插入幂等 + 查询过滤", () => {
    const store = new EventStore(":memory:");
    const e = ev({ event_id: "fixed-1", event_type: "story_complete", project_id: "p1" });
    expect(store.insert(e)).toBe(true);
    expect(store.insert(e)).toBe(false); // 幂等：重复 event_id 忽略
    store.insert(ev({ event_type: "skill_start", project_id: "p2" }));
    expect(store.count()).toBe(2);
    expect(store.all({ project_id: "p1" }).length).toBe(1);
    store.close();
  });

  test("latestPlanSnapshots 对同 project/root 取最新", () => {
    const store = new EventStore(":memory:");
    const older = ev({
      schema_version: 2,
      event_id: "plan-old",
      event_type: "plan_sync",
      project_id: "p1",
      ts: "2026-06-14T00:00:00.000Z",
      attrs: {
        plan: {
          root: "E002",
          generated_at: "2026-06-14T00:00:00.000Z",
          nodes: [{ level: "T", id: "T001", parent: "S001", name: "old" }],
        },
      },
    });
    const newer = ev({
      schema_version: 2,
      event_id: "plan-new",
      event_type: "plan_sync",
      project_id: "p1",
      ts: "2026-06-14T01:00:00.000Z",
      attrs: {
        plan: {
          root: "E002",
          generated_at: "2026-06-14T01:00:00.000Z",
          nodes: [{ level: "T", id: "T001", parent: "S001", name: "new" }],
        },
      },
    });
    const otherProject = ev({
      schema_version: 2,
      event_id: "plan-other",
      event_type: "plan_sync",
      project_id: "p2",
      ts: "2026-06-14T02:00:00.000Z",
      attrs: { plan: { root: "E002", generated_at: "2026-06-14T02:00:00.000Z", nodes: [] } },
    });

    store.insert(older);
    store.insert(newer);
    store.insert(otherProject);

    const all = store.latestPlanSnapshots();
    expect(all.length).toBe(2);
    expect(all.find((plan) => plan.root === "E002" && plan.nodes.length > 0)?.nodes[0].name).toBe("new");
    const p1 = store.latestPlanSnapshots("p1");
    expect(p1.length).toBe(1);
    expect(p1[0].nodes[0].name).toBe("new");
    store.close();
  });

  test("actors 空表迁移回填 Allen，改名不改 events.actor_id，无行回退字面 id", () => {
    const store = new EventStore(":memory:");
    store.insert(ev({ actor_id: "allen-id", event_id: "actor-event-1" }));

    expect(store.listActors()).toEqual([
      { actor_id: "allen-id", display_name: "Allen", role: "dev" },
    ]);
    expect(store.resolveName("allen-id")).toBe("Allen");

    const renamed = store.upsertActor({ actor_id: "allen-id", display_name: "Allen Zhang", role: "dev" });
    expect(renamed.display_name).toBe("Allen Zhang");
    expect(store.resolveName("allen-id")).toBe("Allen Zhang");
    expect(store.all()[0].actor_id).toBe("allen-id");
    expect(store.resolveName("missing-id")).toBe("missing-id");
    store.close();
  });

  test("user_prefs 支持 upsert 往返并在无行时派生默认", () => {
    const store = new EventStore(":memory:");
    store.insert(ev({ actor_id: "pm-1", actor_role: "pm", project_id: "p1", event_id: "pref-1" }));
    store.insert(ev({ actor_id: "pm-1", actor_role: "pm", project_id: "p2", event_id: "pref-2" }));
    store.upsertActor({ actor_id: "pm-1", display_name: "Pat", role: "pm" });

    expect(store.getPrefs("pm-1")).toEqual({
      actor_id: "pm-1",
      watched_projects: ["p1", "p2"],
      role_view: "boss",
    });

    store.upsertPrefs("pm-1", { watched_projects: ["p2"], role_view: "qa" });
    expect(store.getPrefs("pm-1")).toEqual({
      actor_id: "pm-1",
      watched_projects: ["p2"],
      role_view: "qa",
    });
    store.close();
  });
});

describe("plan-sync.sh", () => {
  test("--dry-run 对 fixture 输出符合 PlanSnapshot 契约", async () => {
    const epicDir = join(TELEMETRY_DIR, "test/fixtures/E999-sample");
    const proc = Bun.spawn({
      cmd: ["bash", join(TELEMETRY_DIR, "plan-sync.sh"), "--epic-dir", epicDir, "--project", "fixture", "--dry-run"],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const snapshot = JSON.parse(stdout) as { root: string; nodes: Record<string, unknown>[] };
    expect(snapshot.root).toBe("E999");
    expect(snapshot.nodes.length).toBe(6);

    const epic = snapshot.nodes.find((node) => node.level === "E");
    expect(epic?.id).toBe("E999");
    expect(epic?.parent).toBeNull();
    expect(epic?.estimate_tokens).toEqual([10000, 20000]);

    const s1 = snapshot.nodes.find((node) => node.id === "S001" && node.level === "S");
    expect(s1?.parent).toBe("E999");
    expect(s1?.status).toBe("执行中");
    expect(s1?.estimate_tokens).toEqual([2000, 4000]);
    expect(s1?.estimate_hours).toBe(3);
    expect(s1?.source).toMatchObject({
      path: "telemetry/test/fixtures/E999-sample/sprints/S001-build/plan.md",
      heading: "S001 Build Core",
      line: 1,
    });

    const s2 = snapshot.nodes.find((node) => node.id === "S002" && node.level === "S");
    expect(s2?.deps).toEqual(["S001"]);
    expect(s2?.estimate_tokens).toEqual([500, 1000]);
    expect(s2?.estimate_hours).toBe(1.5);

    const t2 = snapshot.nodes.find((node) => node.id === "T002" && node.parent === "S001");
    expect(t2?.deps).toEqual(["T001"]);
    expect(t2?.estimate_tokens).toEqual([1000, 2000]);
    expect(t2?.source).toMatchObject({
      path: "telemetry/test/fixtures/E999-sample/sprints/S001-build/plan.md",
      heading: "Task 清单与指标",
    });

    const smoke = snapshot.nodes.find((node) => node.id === "T001" && node.parent === "S002");
    expect(smoke?.status).toBe("未开始");
    expect(smoke?.estimate_tokens).toEqual([2000, 2000]);
    expect(smoke?.estimate_hours).toBeNull();
  });

  test("--dry-run 支持 Epic 计划中的 Sprint 清单标题", async () => {
    const dir = await Bun.$`mktemp -d`.text();
    const epicDir = join(dir.trim(), "E888-real-heading");
    const sprintDir = join(epicDir, "sprints/S001-build");
    await Bun.$`mkdir -p ${sprintDir}`.quiet();
    await Bun.write(join(epicDir, "plan.md"), `# E888 Real Heading

## 终止契约

| 项 | 内容 |
|---|---|
| Token 预算上限 | 3k-5k |

## Sprint 清单

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|---|---|
| S001 | Build usable report | Must Deliver | — | 否 | 执行中 | 1k-2k | [plan](sprints/S001-build/plan.md) |
`);
    await Bun.write(join(sprintDir, "plan.md"), `# S001 Build usable report

## Task 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|---|---|
| T001 | Wire plan data | Must Deliver | — | 否 | 未开始 | 1k | — |
`);

    const proc = Bun.spawn({
      cmd: ["bash", join(TELEMETRY_DIR, "plan-sync.sh"), "--epic-dir", epicDir, "--project", "fixture", "--dry-run"],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const snapshot = JSON.parse(stdout) as { root: string; nodes: Record<string, unknown>[] };
    const sprint = snapshot.nodes.find((node) => node.level === "S" && node.id === "S001");

    expect(snapshot.root).toBe("E888");
    expect(sprint).toMatchObject({
      parent: "E888",
      name: "Build usable report",
      status: "执行中",
      estimate_tokens: [1000, 2000],
    });
  });

  test("--dry-run 将顶层已收口同步为已完成", async () => {
    const dir = await Bun.$`mktemp -d`.text();
    const root = dir.trim();
    const epicDir = join(root, "docs/iteration/epics/E777-closed");
    await Bun.$`mkdir -p ${epicDir}`.quiet();
    await Bun.write(join(root, "docs/iteration/plan.md"), `# Iteration Plan

## Epic 清单

| ID | 名称 | 目标 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|
| E777 | Closed Epic | done | 已收口 | 1k-2k | [plan](epics/E777-closed/plan.md) |
`);
    await Bun.write(join(epicDir, "plan.md"), `# E777 Closed Epic

## Sprint 清单

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|---|---|
| S001 | Annotated Sprint | Must Verify | — | 否 | 已验证（T002） | 1k | — |
`);
    const sprintDir = join(epicDir, "sprints/S001-annotated");
    await Bun.$`mkdir -p ${sprintDir}`.quiet();
    await Bun.write(join(sprintDir, "plan.md"), `# S001 Annotated Sprint

## Task 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|---|---|
| T001 | Contingency not needed | Must Deliver | — | 否 | 未触发（无新增 blocker） | 1k | — |
`);

    const proc = Bun.spawn({
      cmd: ["bash", join(TELEMETRY_DIR, "plan-sync.sh"), "--epic-dir", epicDir, "--project", "fixture", "--dry-run"],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const snapshot = JSON.parse(stdout) as { nodes: Record<string, unknown>[] };
    const epic = snapshot.nodes.find((node) => node.level === "E" && node.id === "E777");
    const sprint = snapshot.nodes.find((node) => node.level === "S" && node.id === "S001");
    const task = snapshot.nodes.find((node) => node.level === "T" && node.id === "T001");
    expect(epic?.status).toBe("已完成");
    expect(sprint?.status).toBe("已验证");
    expect(task?.status).toBe("搁置");
  });

  test("--dry-run 忽略 Epic 表格行之间的空行", async () => {
    const dir = await Bun.$`mktemp -d`.text();
    const root = dir.trim();
    const epicDir = join(root, "docs/iteration/epics/E775-blank-row");
    await Bun.$`mkdir -p ${epicDir}`.quiet();
    await Bun.write(join(root, "docs/iteration/plan.md"), `# Iteration Plan

## Epic 清单

| ID | 名称 | 目标 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|
| E774 | Earlier Epic | done | 已完成 | 1k | — |

| E775 | Closed After Blank | done | 已完成 | 1k | [plan](epics/E775-blank-row/plan.md) |
`);
    await Bun.write(join(epicDir, "plan.md"), "# E775 Closed After Blank\n");

    const proc = Bun.spawn({
      cmd: ["bash", join(TELEMETRY_DIR, "plan-sync.sh"), "--epic-dir", epicDir, "--project", "fixture", "--dry-run"],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const snapshot = JSON.parse(stdout) as { nodes: Record<string, unknown>[] };
    const epic = snapshot.nodes.find((node) => node.level === "E" && node.id === "E775");
    expect(epic?.status).toBe("已完成");
  });

  test("--dry-run 识别中文状态后的说明文本", async () => {
    const dir = await Bun.$`mktemp -d`.text();
    const root = dir.trim();
    const epicDir = join(root, "docs/iteration/epics/E776-annotated-status");
    const sprintDir = join(epicDir, "sprints/S001-annotated");
    await Bun.$`mkdir -p ${sprintDir}`.quiet();
    await Bun.write(join(root, "docs/iteration/plan.md"), `# Iteration Plan

## Epic 清单

| ID | 名称 | 目标 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|
| E776 | Annotated Epic | demo | 执行中；S001 已启动 | 1k-2k | [plan](epics/E776-annotated-status/plan.md) |
`);
    await Bun.write(join(epicDir, "plan.md"), `# E776 Annotated Epic

## Sprint 清单

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|---|---|
| S001 | Annotated Sprint | Must Deliver | — | 否 | 已实现；待独立评审 | 1k | — |
`);
    await Bun.write(join(sprintDir, "plan.md"), `# S001 Annotated Sprint

## Task 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|---|---|
| T001 | Annotated Task | Must Deliver | — | 否 | 执行中 - 收尾中 | 1k | — |
`);

    const proc = Bun.spawn({
      cmd: ["bash", join(TELEMETRY_DIR, "plan-sync.sh"), "--epic-dir", epicDir, "--project", "fixture", "--dry-run"],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const snapshot = JSON.parse(stdout) as { nodes: Record<string, unknown>[] };
    const epic = snapshot.nodes.find((node) => node.level === "E" && node.id === "E776");
    const sprint = snapshot.nodes.find((node) => node.level === "S" && node.id === "S001");
    const task = snapshot.nodes.find((node) => node.level === "T" && node.id === "T001");

    expect(epic?.status).toBe("执行中");
    expect(sprint?.status).toBe("已实现");
    expect(task?.status).toBe("执行中");
  });
});

describe("install.sh", () => {
  test("--init dry-run 推断本地 collector 并计划同步已有 Epic", async () => {
    const dir = await Bun.$`mktemp -d`.text();
    const projectDir = dir.trim();
    const expectedProjectId = projectDir.split("/").pop()?.toLowerCase() ?? "";
    const epicDir = join(projectDir, "docs/iteration/epics/E123-bootstrap");
    const sprintDir = join(epicDir, "sprints/S001-setup");
    await Bun.$`mkdir -p ${sprintDir}`.quiet();
    await Bun.write(join(projectDir, "docs/iteration/plan.md"), `# 迭代计划

## Epic 清单

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 证据 |
|---|---|---|---|---|---|---|
| E123 | Bootstrap | Must Deliver | 无 | 否 | 执行中 | [plan](epics/E123-bootstrap/plan.md) |
`);
    await Bun.write(join(epicDir, "plan.md"), `# E123 Bootstrap

## 终止契约

| 项 | 内容 |
|---|---|
| Token 预算上限 | 1k-2k |

## 结构决策

Epic + 1 Sprint。

## Sprint 清单

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 证据 |
|---|---|---|---|---|---|---|
| S001 | Setup | Must Deliver | 无 | 否 | 执行中 | [plan](sprints/S001-setup/plan.md) |
`);
    await Bun.write(join(sprintDir, "plan.md"), `# S001 Setup

## Task 清单

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 证据 |
|---|---|---|---|---|---|---|
| T001 | Wire telemetry | Must Deliver | 无 | 否 | 未开始 | — |
`);

    const proc = Bun.spawn({
      cmd: [
        "bash",
        join(REPO_DIR, "scripts/install.sh"),
        "--project-dir",
        projectDir,
        "--init",
        "--dry-run",
      ],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        HOME: projectDir,
        FPG_INSTALL_PROBE_ENDPOINTS: "http://localhost:1",
      },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`project-id=${expectedProjectId}`);
    expect(stdout).toContain("telemetry-endpoint=http://localhost:10000");
    expect(stdout).toContain("接入工具自动埋点 hook");
    expect(stdout).toContain("同步已有迭代计划");
    expect(stdout).toContain(`plan-sync E123-bootstrap -> project ${expectedProjectId}`);
    expect(stdout).toContain(`GET http://localhost:10000/stats?project=${expectedProjectId}`);
  });

  test("--tools antigravity 按工具隔离软链、合并/卸载 .agents/hooks.json 命名空间并提示 GEMINI.md 冲突", async () => {
    const dir = await Bun.$`mktemp -d`.text();
    const projectDir = dir.trim();
    const homeDir = join(projectDir, "fake-home");
    await Bun.$`mkdir -p ${join(projectDir, ".agents")} ${homeDir}`.quiet();
    await Bun.write(join(projectDir, "GEMINI.md"), "# Legacy Gemini Rules without canonical pointer\n");
    await Bun.write(
      join(projectDir, ".agents/hooks.json"),
      JSON.stringify({ "lint-checker": { PostToolUse: [{ matcher: "run_command", hooks: [] }] } }, null, 2)
    );

    const installProc = Bun.spawn({
      cmd: [
        "bash",
        join(REPO_DIR, "scripts/install.sh"),
        "--project-dir",
        projectDir,
        "--tools",
        "agy",
        "--wire-hooks",
        "--name",
        "Tester",
      ],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: homeDir, FPG_TELEMETRY_ENDPOINT: "" },
    });
    const [installOut, installErr, installCode] = await Promise.all([
      new Response(installProc.stdout).text(),
      new Response(installProc.stderr).text(),
      installProc.exited,
    ]);
    expect(installErr).toBe("");
    expect(installCode).toBe(0);
    expect(installOut).toContain("检测到 GEMINI.md 未引用 AGENTS.md");
    expect(await Bun.file(join(projectDir, "GEMINI.md")).text()).toBe("# Legacy Gemini Rules without canonical pointer\n");
    expect(await Bun.file(join(projectDir, ".agents/skills/sprint-plan/SKILL.md")).exists()).toBe(true);
    expect(await Bun.file(join(projectDir, ".claude/settings.json")).exists()).toBe(false);
    expect(await Bun.file(join(projectDir, ".codex/hooks.json")).exists()).toBe(false);

    const hooksAfterInstall = await Bun.file(join(projectDir, ".agents/hooks.json")).json();
    expect(hooksAfterInstall["lint-checker"]).toBeDefined();
    expect(hooksAfterInstall["fpg-telemetry"]?.SessionStart?.[0]?.command).toContain("antigravity_hook.sh");
    expect(hooksAfterInstall["fpg-telemetry"]?.Stop?.[0]?.command).toContain('decision');
    expect(hooksAfterInstall["fpg-telemetry"]?.Stop?.[0]?.command).not.toContain(REPO_DIR);

    // 预埋一个 .claude 软链，验证 --tools antigravity --uninstall 不会误删其他工具的软链
    await Bun.$`mkdir -p ${join(projectDir, ".claude/skills")}`.quiet();
    await Bun.$`ln -snf ${join(REPO_DIR, "skills/sprint-plan")} ${join(projectDir, ".claude/skills/sprint-plan")}`.quiet();

    const uninstallProc = Bun.spawn({
      cmd: [
        "bash",
        join(REPO_DIR, "scripts/install.sh"),
        "--project-dir",
        projectDir,
        "--tools",
        "antigravity",
        "--uninstall",
      ],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: homeDir },
    });
    const [, uninstallErr, uninstallCode] = await Promise.all([
      new Response(uninstallProc.stdout).text(),
      new Response(uninstallProc.stderr).text(),
      uninstallProc.exited,
    ]);
    expect(uninstallErr).toBe("");
    expect(uninstallCode).toBe(0);
    expect(await Bun.file(join(projectDir, ".agents/skills/sprint-plan/SKILL.md")).exists()).toBe(false);
    expect(await Bun.file(join(projectDir, ".claude/skills/sprint-plan/SKILL.md")).exists()).toBe(true);

    const hooksAfterUninstall = await Bun.file(join(projectDir, ".agents/hooks.json")).json();
    expect(hooksAfterUninstall["fpg-telemetry"]).toBeUndefined();
    expect(hooksAfterUninstall["lint-checker"]).toBeDefined();

    // --scope user 路径验证（dry-run）
    const userDryProc = Bun.spawn({
      cmd: [
        "bash",
        join(REPO_DIR, "scripts/install.sh"),
        "--project-dir",
        projectDir,
        "--tools",
        "antigravity",
        "--scope",
        "user",
        "--dry-run",
      ],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: homeDir },
    });
    const [userDryOut, , userDryCode] = await Promise.all([
      new Response(userDryProc.stdout).text(),
      new Response(userDryProc.stderr).text(),
      userDryProc.exited,
    ]);
    expect(userDryCode).toBe(0);
    expect(userDryOut).toContain(`${homeDir}/.gemini/config/skills`);

    // macOS 系统 /bin/bash (Bash 3.2) + LANG=C.UTF-8 兼容性与空 .agents 目录清理校验
    const cleanProj = join(projectDir, "clean-proj");
    await Bun.$`mkdir -p ${cleanProj}`.quiet();
    for (const extraArgs of [
      ["--tools", "antigravity", "--init", "--dry-run"],
      ["--tools", "", "--dry-run"],
      ["--tools", "antigravity", "--name", "Tester"],
      ["--tools", "antigravity", "--uninstall"],
    ]) {
      const sysProc = Bun.spawn({
        cmd: ["/bin/bash", join(REPO_DIR, "scripts/install.sh"), "--project-dir", cleanProj, ...extraArgs],
        cwd: REPO_DIR,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: homeDir, LANG: "C.UTF-8", FPG_INSTALL_PROBE_ENDPOINTS: "http://127.0.0.1:1" },
      });
      const [, sysErr, sysCode] = await Promise.all([
        new Response(sysProc.stdout).text(),
        new Response(sysProc.stderr).text(),
        sysProc.exited,
      ]);
      expect(sysErr).toBe("");
      expect(sysCode).toBe(0);
    }
    expect(await Bun.file(join(cleanProj, ".agents")).exists()).toBe(false);
  });
});

describe("collector.sh", () => {
  test("config 从 .env 风格文件读取默认启动配置且不打印 token", async () => {
    const dir = await Bun.$`mktemp -d`.text();
    const envPath = join(dir.trim(), ".env");
    await Bun.write(envPath, [
      "FPG_TELEMETRY_PORT=19090",
      "FPG_TELEMETRY_DB=./data/custom.db",
      "FPG_TELEMETRY_TOKEN=secret-value",
      "",
    ].join("\n"));

    const proc = Bun.spawn({
      cmd: ["bash", join(TELEMETRY_DIR, "bin/collector.sh"), "config"],
      cwd: TELEMETRY_DIR,
      env: { ...process.env, FPG_TELEMETRY_ENV: envPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("FPG_TELEMETRY_PORT=19090");
    expect(stdout).toContain("FPG_TELEMETRY_DB=./data/custom.db");
    expect(stdout).toContain("FPG_TELEMETRY_TOKEN=(set)");
    expect(stdout).not.toContain("secret-value");
  });
});

describe("fpg-check status_consistency", () => {
  test("父子状态矛盾输出 WARN 且不阻断", async () => {
    const dir = await Bun.$`mktemp -d`.text();
    const root = dir.trim();
    const epicDir = join(root, "docs/iteration/epics/E777-demo");
    const sprintDir = join(epicDir, "sprints/S001-demo");
    await Bun.$`mkdir -p ${join(root, "docs/iteration")}`.quiet();
    await Bun.$`mkdir -p ${sprintDir}`.quiet();
    await Bun.write(join(root, "docs/iteration/plan.md"), `# 迭代 Epic 总计划

## Epic 清单与指标

| ID | 名称 | 目标 | 状态 | 证据 |
|---|---|---|---|---|
| E777 | Demo | demo | 未开始 | — |
`);
    await Bun.write(join(epicDir, "plan.md"), `# E777 Demo

## 终止契约

| 项 | 内容 |
|---|---|
| Definition-of-Done | demo |
| Sprint 预算上限 | 1 |

## 结构决策

Epic + 1 Sprint。

## Sprint 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|---|---|
| S001 | active sprint | Must Deliver | — | 否 | 未开始 | 1k-2k | — |

\`\`\`mermaid
graph LR
  S001
\`\`\`
`);
    const planPath = join(sprintDir, "plan.md");
    await Bun.write(planPath, `# S001 Demo

## 终止契约

| 项 | 内容 |
|---|---|
| Definition-of-Done | demo |
| Sprint 预算上限 | 1 |

## 结构决策

单 Sprint。

## Task 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 估计Token | 证据 |
|---|---|---|---|---|---|---|---|
| T001 | done child | Must Deliver | — | 否 | 已完成 | 1k-2k | — |
| T002 | active child | Must Deliver | — | 否 | 执行中 | 1k-2k | — |

\`\`\`mermaid
graph LR
  T001 --> T002
\`\`\`
`);

    const proc = Bun.spawn({
      cmd: ["bash", join(REPO_DIR, "project-template/bin/fpg-check.sh"), "plan-lint", planPath],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("WARN status_consistency");
    expect(stdout).toContain("状态过期：父级应至少为执行中");
  });
});

describe("fpg-check plan identity rules", () => {
  async function writeSprintPlan(taskRows: string): Promise<string> {
    const dir = await Bun.$`mktemp -d`.text();
    const root = dir.trim();
    const sprintDir = join(root, "docs/iteration/epics/E888-demo/sprints/S001-demo");
    await Bun.$`mkdir -p ${sprintDir}`.quiet();
    const planPath = join(sprintDir, "plan.md");
    await Bun.write(planPath, `# S001 Demo

## Task 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 证据 |
|---|---|---|---|---|---|---|
${taskRows}

\`\`\`mermaid
graph LR
  T001
\`\`\`
`);
    return planPath;
  }

  async function runPlanLint(planPath: string) {
    const proc = Bun.spawn({
      cmd: ["bash", join(REPO_DIR, "project-template/bin/fpg-check.sh"), "plan-lint", planPath],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  test("拒绝组合 Task ID，避免 T003-T004 这类非法归因", async () => {
    const planPath = await writeSprintPlan(
      "| T003-T004 | combined work | Must Deliver | — | 否 | 未开始 | — |\n",
    );

    const result = await runPlanLint(planPath);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain("STOP task_id");
    expect(result.stdout).toContain("T003-T004");
  });

  test("拒绝超过 4 个 Task 的 Sprint 计划，要求合并过细拆分", async () => {
    const planPath = await writeSprintPlan(
      [
        "| T001 | one | Must Deliver | — | 否 | 未开始 | — |",
        "| T002 | two | Must Deliver | — | 否 | 未开始 | — |",
        "| T003 | three | Must Verify | — | 否 | 未开始 | — |",
        "| T004 | four | Supporting | — | 否 | 未开始 | — |",
        "| T005 | five | Supporting | — | 否 | 未开始 | — |",
      ].join("\n"),
    );

    const result = await runPlanLint(planPath);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain("STOP task_granularity");
  });
});

describe("fpg-check narrative-consistency", () => {
  async function makeNarrativeProject(): Promise<{ root: string; epicDir: string }> {
    const dir = await Bun.$`mktemp -d`.text();
    const root = dir.trim();
    const epicDir = join(root, "docs/iteration/epics/E009-narrative-gate");
    const sprintDir = join(epicDir, "sprints/S001-runtime-truth");
    await Bun.$`mkdir -p ${sprintDir} ${join(root, "src/config")} ${join(root, "test")}`.quiet();

    await Bun.write(join(epicDir, "plan.md"), `# E009 Narrative Gate

## 范围裁定

- 配置 parser 推迟 S002。

## Sprint 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 证据 |
|---|---|---|---|---|---|---|
| S001 | runtime truth | Must Deliver | — | 否 | 已实现 | — |
`);
    await Bun.write(join(sprintDir, "smoke-report.md"), `# Smoke Report

| 项 | 状态 | 说明 |
|---|---|---|
| E006/E008 conflict | 待审批 | 不在 S001 修改 |
`);
    await Bun.write(join(sprintDir, "test-regression-review.md"), `# Test Regression Review

- A005/A006 已按用户审批调整。
`);
    await Bun.write(join(sprintDir, "worklog.md"), `# Worklog

- E006/E008 conflict 已调整，回归 45 pass。
`);
    await Bun.write(join(root, "src/config/parser.ts"), "export function parseConfig(input: string) { return input.trim(); }\n");
    await Bun.write(join(root, "test/config-parser.test.ts"), "test('config parser parses values', () => {});\n");

    return { root, epicDir };
  }

  async function runNarrativeConsistency(epicDir: string, extraArgs: string[] = []) {
    const proc = Bun.spawn({
      cmd: ["bash", join(REPO_DIR, "project-template/bin/fpg-check.sh"), "narrative-consistency", epicDir, ...extraArgs],
      cwd: REPO_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  test("发现同一冲突项同时写待审批与已调整", async () => {
    const { epicDir } = await makeNarrativeProject();

    const result = await runNarrativeConsistency(epicDir);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("WARN narrative_conflict");
    expect(result.stdout).toContain("E006/E008 conflict");
    expect(result.stdout).toContain("待审批");
    expect(result.stdout).toContain("已调整");
  });

  test("发现 plan 标推迟但对应代码与测试已存在", async () => {
    const { epicDir } = await makeNarrativeProject();

    const result = await runNarrativeConsistency(epicDir, ["--term", "配置 parser"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("WARN narrative_deferred_implemented");
    expect(result.stdout).toContain("配置 parser");
    expect(result.stdout).toContain("推迟");
    expect(result.stdout).toContain("src/config/parser.ts");
    expect(result.stdout).toContain("test/config-parser.test.ts");
  });
});

describe("tool_hook current-task attribution validation", () => {
  async function makeHookProject(taskMarker: string): Promise<{ root: string; queue: string }> {
    const dir = await Bun.$`mktemp -d`.text();
    const root = dir.trim();
    const epicDir = join(root, "docs/iteration/epics/E123-demo");
    const sprintDir = join(epicDir, "sprints/S001-demo");
    const queue = join(root, "queue");
    await Bun.$`mkdir -p ${sprintDir} ${join(root, ".fpg")} ${queue} ${join(root, "home")}`.quiet();
    await Bun.write(join(epicDir, "plan.md"), `# E123 Demo

## Sprint 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 证据 |
|---|---|---|---|---|---|---|
| S001 | sprint | Must Deliver | — | 否 | 执行中 | — |
`);
    await Bun.write(join(sprintDir, "plan.md"), `# S001 Demo

## Task 清单与指标

| ID | 名称 | 分类 | 前置 | 可并行 | 状态 | 证据 |
|---|---|---|---|---|---|---|
| T001 | valid task | Must Deliver | — | 否 | 执行中 | — |
`);
    await Bun.write(join(root, ".fpg/current-task"), taskMarker);
    return { root, queue };
  }

  async function runHook(root: string, queue: string) {
    const proc = Bun.spawn({
      cmd: ["bash", join(REPO_DIR, "telemetry/hooks/tool_hook.sh"), "test"],
      cwd: root,
      env: {
        ...Bun.env,
        FPG_HOME: REPO_DIR,
        FPG_PROJECT: "hook-demo",
        FPG_TELEMETRY_ENDPOINT: "",
        FPG_TELEMETRY_QUEUE: queue,
        FPG_TELEMETRY_DISABLED: "0",
        HOME: join(root, "home"),
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    proc.stdin.write(
      JSON.stringify({ hook_event_name: "Stop", cwd: root, session_id: "session-1", turn_id: "turn-1" }),
    );
    proc.stdin.end();
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const files = await Array.fromAsync(new Bun.Glob("*.json").scan({ cwd: queue }));
    const payload = JSON.parse(await Bun.file(join(queue, files[0])).text());
    return { stdout, stderr, exitCode, payload };
  }

  test("合法 current-task 会提交精确 E/S/T 归因", async () => {
    const { root, queue } = await makeHookProject(
      [
        "epic=E123",
        "epic_path=docs/iteration/epics/E123-demo/plan.md",
        "sprint=S001",
        "sprint_path=docs/iteration/epics/E123-demo/sprints/S001-demo/plan.md",
        "task=T001",
        "task_path=docs/iteration/epics/E123-demo/sprints/S001-demo/plan.md",
        "skill=sprint-develop",
        "phase=sprint_develop",
      ].join("\n"),
    );

    const result = await runHook(root, queue);

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.payload.attrs.epic).toBe("E123");
    expect(result.payload.attrs.sprint).toBe("S001");
    expect(result.payload.attrs.task).toBe("T001");
  });

  test("非法 current-task 不提交 E/S/T 归因，但保留回合事件和错误原因", async () => {
    const { root, queue } = await makeHookProject(
      [
        "epic=E123",
        "epic_path=docs/iteration/epics/E123-demo/plan.md",
        "sprint=S001",
        "sprint_path=docs/iteration/epics/E123-demo/sprints/S001-demo/plan.md",
        "task=T003-T004",
        "task_path=docs/iteration/epics/E123-demo/sprints/S001-demo/plan.md",
        "skill=sprint-develop",
        "phase=sprint_develop",
      ].join("\n"),
    );

    const result = await runHook(root, queue);

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.payload.event_type).toBe("turn_complete");
    expect(result.payload.attrs.epic).toBeUndefined();
    expect(result.payload.attrs.sprint).toBeUndefined();
    expect(result.payload.attrs.task).toBeUndefined();
    expect(result.payload.attrs.attribution_error).toContain("task");
  });
});

describe("dashboard", () => {
  test("renderStatsDashboard 输出看板锚点与状态漂移徽标", () => {
    const stats = {
      generated_at: "2026-06-14T00:00:00.000Z",
      viewer: { actor_id: "dev-a", display_name: "Dev A", role_view: "dev", watched_projects: ["p1"] },
      projects: [
        {
          level: "P",
          id: "p1",
          name: "p1",
          status: "",
          plan: { estimate_tokens: [0, 0], estimate_hours: null },
          actual: { tokens: 1200, active_hours: 1.2, sessions: 1, turns: 2 },
          deviation: { tokens: null, hours: null },
          source_url: null,
          status_drift: { drift: true, reason: "有实测活动但状态仍未开始" },
          gantt: { start: "2026-06-14T00:00:00Z", end: "2026-06-14T02:00:00Z", status4: "执行中", blocked: false, critical: false, deps: [] },
          children: [],
          epics: [
            {
              level: "E",
              id: "-",
              name: "-",
              status: "",
              plan: { estimate_tokens: [0, 0], estimate_hours: null },
              actual: { tokens: 10, active_hours: 0.1, sessions: 1, turns: 1 },
              deviation: { tokens: null, hours: null },
              source_url: null,
              status_drift: { drift: true, reason: "有实测活动但状态仍未开始" },
              gantt: { start: "2026-06-13T00:00:00Z", end: "2026-06-13T02:00:00Z", status4: "未开始", blocked: false, critical: false, deps: [] },
              children: [],
            },
            {
              level: "E",
              id: "E001",
              name: "Epic",
              status: "未开始",
              plan: { estimate_tokens: [1000, 2000], estimate_hours: 2 },
              actual: { tokens: 1200, active_hours: 1.2, sessions: 1, turns: 2 },
              deviation: { tokens: -300, hours: -0.8 },
              source_url: "vscode://file//tmp/plan.md:1",
              status_drift: { drift: true, reason: "有实测活动但状态仍未开始" },
              gantt: { start: "2026-06-14T00:00:00Z", end: "2026-06-14T02:00:00Z", status4: "执行中", blocked: false, critical: true, deps: [] },
              children: [
                {
                  level: "S",
                  id: "S001",
                  name: "Done Sprint",
                  status: "已完成",
                  plan: { estimate_tokens: [1000, 1000], estimate_hours: 1 },
                  actual: { tokens: 1000, active_hours: 1, sessions: 1, turns: 1 },
                  deviation: { tokens: 0, hours: 0 },
                  source_url: null,
                  status_drift: { drift: false, reason: "" },
                  gantt: { start: null, end: null, status4: "已关闭", blocked: false, critical: false, deps: [] },
                  children: [],
                },
                {
                  level: "S",
                  id: "S002",
                  name: "Active Sprint",
                  status: "执行中",
                  plan: { estimate_tokens: [1000, 1000], estimate_hours: 1 },
                  actual: { tokens: 200, active_hours: 0.2, sessions: 1, turns: 1 },
                  deviation: { tokens: -800, hours: -0.8 },
                  source_url: null,
                  status_drift: { drift: false, reason: "" },
                  gantt: { start: null, end: null, status4: "执行中", blocked: false, critical: false, deps: [] },
                  children: [
                    {
                      level: "T",
                      id: "T001",
                      name: "Open Task",
                      status: "未开始",
                      plan: { estimate_tokens: [100, 100], estimate_hours: null },
                      actual: { tokens: 0, active_hours: 0, sessions: 0, turns: 0 },
                      deviation: { tokens: -100, hours: null },
                      source_url: null,
                      status_drift: { drift: false, reason: "" },
                      gantt: { start: null, end: null, status4: "未开始", blocked: false, critical: false, deps: [] },
                      children: [],
                    },
                  ],
                },
              ],
            },
            {
              level: "E",
              id: "E003",
              name: "Done Epic",
              status: "已完成",
              plan: { estimate_tokens: [1000, 2000], estimate_hours: 2 },
              actual: { tokens: 1500, active_hours: 2, sessions: 1, turns: 1 },
              deviation: { tokens: 0, hours: 0 },
              source_url: null,
              status_drift: { drift: false, reason: "" },
              gantt: { start: null, end: null, status4: "已关闭", blocked: false, critical: false, deps: [] },
              children: [],
            },
            {
              level: "E",
              id: "E002",
              name: "Later Epic",
              status: "执行中",
              plan: { estimate_tokens: [1000, 2000], estimate_hours: 2 },
              actual: { tokens: 400, active_hours: 0.4, sessions: 1, turns: 1 },
              deviation: { tokens: -1100, hours: -1.6 },
              source_url: null,
              status_drift: { drift: false, reason: "" },
              gantt: { start: "2026-06-15T00:00:00Z", end: "2026-06-15T02:00:00Z", status4: "执行中", blocked: false, critical: false, deps: [] },
              children: [],
            },
          ],
        },
      ],
      dims: {
        agent: [{ k: "codex", tokens: 1200 }],
        skill: [{ k: "sprint-develop", tokens: 1200 }],
        tool: [{ k: "无", tokens: 1200 }],
      },
      developers: [{ actor_id: "dev-a", display_name: "Dev A", tokens: 1200, active_hours: 1.2, tasks_done: 1 }],
    };

    const html = renderStatsDashboard(stats);
    expect(html).toContain('id="gantt"');
    expect(html).toContain('id="v-drill"');
    expect(html).toContain("<h2>迭代进展明细</h2>");
    expect(html).not.toContain("<h2>下钻</h2>");
    expect(html).toContain('id="dim-agent"');
    expect(html).toContain('id="dim-skill"');
    expect(html).toContain('id="dim-tool"');
    expect(html).toContain("关键路径");
    expect(html).toContain("⚠ 状态疑似过期");
    expect(html).toContain('title="有实测活动但状态仍未开始"');
    expect(html).toContain('name="watched-project" value="p1" checked');
    expect(html).toContain("E001 Epic");
    expect(html).toContain("E002 Later Epic");
    expect(html).toContain("/^E\\d+/");
    expect(html).toContain('id="show-completed"');
    expect(html).toContain('class="treelist"');
    expect(html).toContain('data-level="E" data-complete="false" data-expanded="false"');
    expect(html).toContain('data-level="S" data-complete="true" data-expanded="false" hidden');
    expect(html).toContain('data-level="T" data-complete="false" data-expanded="false" hidden');
    expect(html).toContain('data-tree-toggle=');
    expect(html).toContain("applyDrillTree");
    expect(html).not.toContain("Epic 并行行");
    expect(html).not.toContain('data-id="-"');
    expect(html).not.toContain('<span title="-">-</span>');
    const lefts = [...html.matchAll(/data-id="E00[12]" data-left="([0-9.]+)"/g)].map((match) => match[1]);
    expect(lefts.length).toBe(2);
    expect(new Set(lefts).size).toBe(2);
  });
});

describe("server actors API", () => {
  test("GET/PUT /api/actors 往返，空 display_name 返回 400，事件 actor_id 不变", async () => {
    const store = new EventStore(":memory:");
    store.insert(ev({ actor_id: "dev-1", event_id: "server-actor-1" }));
    const fetch = createTelemetryHandler(store, "");

    const before = await fetch(new Request("http://local/api/actors"));
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual([{ actor_id: "dev-1", display_name: "Allen", role: "dev" }]);

    const renamed = await fetch(
      new Request("http://local/api/actors/dev-1", {
        method: "PUT",
        body: JSON.stringify({ display_name: "Dev One", role: "qa" }),
      }),
    );
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toEqual({ actor_id: "dev-1", display_name: "Dev One", role: "qa" });
    expect(store.all()[0].actor_id).toBe("dev-1");

    const bad = await fetch(
      new Request("http://local/api/actors/dev-1", {
        method: "PUT",
        body: JSON.stringify({ display_name: "" }),
      }),
    );
    expect(bad.status).toBe(400);
    store.close();
  });

  test("PUT /api/actors 使用 Bearer 鉴权", async () => {
    const store = new EventStore(":memory:");
    const fetch = createTelemetryHandler(store, "secret");

    const denied = await fetch(
      new Request("http://local/api/actors/dev-2", {
        method: "PUT",
        body: JSON.stringify({ display_name: "Denied" }),
      }),
    );
    expect(denied.status).toBe(401);

    const ok = await fetch(
      new Request("http://local/api/actors/dev-2", {
        method: "PUT",
        headers: { Authorization: "Bearer secret" },
        body: JSON.stringify({ display_name: "Allowed" }),
      }),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ actor_id: "dev-2", display_name: "Allowed", role: "dev" });
    store.close();
  });
});

describe("server prefs API", () => {
  test("GET/PUT /api/prefs 往返，缺 actor 返回 400，PUT 使用 Bearer 鉴权", async () => {
    const store = new EventStore(":memory:");
    store.insert(ev({ actor_id: "pm-2", actor_role: "pm", project_id: "p-a", event_id: "prefs-route-1" }));
    store.insert(ev({ actor_id: "pm-2", actor_role: "pm", project_id: "p-b", event_id: "prefs-route-2" }));
    store.upsertActor({ actor_id: "pm-2", display_name: "PM Two", role: "pm" });
    const fetch = createTelemetryHandler(store, "secret");

    const missing = await fetch(new Request("http://local/api/prefs"));
    expect(missing.status).toBe(400);

    const derived = await fetch(new Request("http://local/api/prefs?actor=pm-2"));
    expect(derived.status).toBe(200);
    expect(await derived.json()).toEqual({
      actor_id: "pm-2",
      watched_projects: ["p-a", "p-b"],
      role_view: "boss",
    });

    const denied = await fetch(
      new Request("http://local/api/prefs?actor=pm-2", {
        method: "PUT",
        body: JSON.stringify({ watched_projects: ["p-b"], role_view: "qa" }),
      }),
    );
    expect(denied.status).toBe(401);

    const saved = await fetch(
      new Request("http://local/api/prefs?actor=pm-2", {
        method: "PUT",
        headers: { Authorization: "Bearer secret" },
        body: JSON.stringify({ watched_projects: ["p-b"], role_view: "qa" }),
      }),
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      actor_id: "pm-2",
      watched_projects: ["p-b"],
      role_view: "qa",
    });

    const after = await fetch(new Request("http://local/api/prefs?actor=pm-2"));
    expect(await after.json()).toEqual({
      actor_id: "pm-2",
      watched_projects: ["p-b"],
      role_view: "qa",
    });
    store.close();
  });
});

describe("server stats API", () => {
  test("GET /stats 返回 buildStats 契约形状并带 viewer", async () => {
    const store = new EventStore(":memory:");
    store.insert(ev({ actor_id: "viewer-1", project_id: "p-route", event_id: "stats-route-1" }));
    store.upsertActor({ actor_id: "viewer-1", display_name: "Viewer One", role: "dev" });
    const fetch = createTelemetryHandler(store, "");

    const res = await fetch(new Request("http://local/stats?project=p-route&actor=viewer-1"));
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.viewer).toEqual({
      actor_id: "viewer-1",
      display_name: "Viewer One",
      role_view: "dev",
      watched_projects: ["p-route"],
    });
    expect(body).toHaveProperty("projects");
    expect(body).toHaveProperty("dims");
    expect(body).toHaveProperty("developers");
    expect(body).not.toHaveProperty("total_events");
    store.close();
  });
});
