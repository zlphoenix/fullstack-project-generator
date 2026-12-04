import type { TelemetryEvent } from "./schema.ts";
import type { RecordEntry } from "./observatory-store.ts";
export const METRIC_VERSION = "fpg-observatory-1";
const num = (n: any): number | null =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
export const turnTokens = (e: TelemetryEvent) =>
  num((e.attrs.usage as any)?.turn_total_tokens);
export function taskRefs(e: TelemetryEvent): string[] {
  const a = e.attrs;
  const explicit = Array.isArray(a.task_refs)
    ? a.task_refs.filter(
        (x): x is string =>
          typeof x === "string" && x.startsWith(e.project_id + "/") && /^.+\/E\d+\/S\d+\/T\d+$/.test(x),
      )
    : [];
  if (explicit.length) return [...new Set(explicit)];
  return a.epic && a.sprint && a.task
    ? [`${e.project_id}/${a.epic}/${a.sprint}/${a.task}`]
    : [];
}
export function eventRow(e: TelemetryEvent) {
  const a = e.attrs as any;
  return {
    ...e,
    type: e.event_type,
    agent: e.tool,
    model: a.model ?? a.runtime?.model ?? a.config?.model ?? null,
    session: a.session_id ?? null,
    task_refs: taskRefs(e),
    task_key: taskRefs(e).length === 1 ? taskRefs(e)[0] : null,
    tokens: e.event_type === "turn_complete" ? turnTokens(e) : null,
  };
}
export function filterEvents(
  events: TelemetryEvent[],
  q: URLSearchParams,
): TelemetryEvent[] {
  return events.filter((e) => {
    const r = eventRow(e);
    for (const [param, value] of [
      ["project", e.project_id],
      ["project_id", e.project_id],
      ["type", e.event_type],
      ["event_type", e.event_type],
      ["agent", e.tool],
      ["tool", e.tool],
      ["model", r.model],
      ["skill", e.skill],
      ["actor", e.actor_id],
      ["session", r.session],
      ["outcome", e.outcome],
      ["epic", e.attrs.epic],
      ["sprint", e.attrs.sprint],
      ["task", e.attrs.task],
    ])
      if (q.get(param) && q.get(param) !== String(value ?? "")) return false;
    if (q.get("task_key") && !r.task_refs.includes(q.get("task_key")!))
      return false;
    if (q.get("since") && Date.parse(e.ts) < Date.parse(q.get("since")!))
      return false;
    if (q.get("until") && Date.parse(e.ts) >= Date.parse(q.get("until")!))
      return false;
    if (
      q.get("q") &&
      !JSON.stringify(r).toLowerCase().includes(q.get("q")!.toLowerCase())
    )
      return false;
    return true;
  });
}
export function paginate<T extends Record<string, any>>(
  items: T[],
  q: URLSearchParams,
) {
  const sort = q.get("sort") ?? "ts",
    order = q.get("order") === "asc" ? 1 : -1;
  items = [...items].sort((a, b) => {
    const av = a[sort],
      bv = b[sort];
    return (
      (typeof av === "number" && typeof bv === "number"
        ? av - bv
        : String(av ?? "").localeCompare(String(bv ?? ""))) * order
    );
  });
  const page = Math.max(1, Math.floor(Number(q.get("page")) || 1)),
    page_size = Math.min(
      200,
      Math.max(1, Math.floor(Number(q.get("page_size")) || 50)),
    );
  return {
    items: items.slice((page - 1) * page_size, page * page_size),
    total: items.length,
    page,
    page_size,
  };
}
export function queryEvents(
  events: TelemetryEvent[],
  q = new URLSearchParams(),
) {
  return paginate(filterEvents(events, q).map(eventRow), q);
}
export function sourceUrl(source: any, branch = "main") {
  if (!source?.repo_url) return null;
  try {
    const u = new URL(source.repo_url.replace(/\.git$/, ""));
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password)
      return null;
    const ref = source.commit || branch;
    const p = String(source.path ?? "")
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    return `${u.toString().replace(/\/$/, "")}${u.hostname === "github.com" ? "/blob/" : "/-/blob/"}${encodeURIComponent(ref)}/${p}${source.line ? `#L${source.line}` : ""}`;
  } catch {
    return null;
  }
}
export interface PlanVersion {
  id: string;
  project_id: string;
  root: string;
  ts: string;
  event_id: string;
  source: any;
  nodes: any[];
  reason: string;
}
function indexedNodes(nodes: any[], root: string, project: string) {
  const m = new Map<string, any>();
  for (const n of nodes) {
    let key = `${project}/${root}`;
    if (n.level === "S") key += `/${n.id}`;
    if (n.level === "T") key += `/${n.parent}/${n.id}`;
    m.set(key, n);
  }
  return m;
}
export function planVersions(events: TelemetryEvent[]): PlanVersion[] {
  return events
    .filter((e) => e.event_type === "plan_sync" && (e.attrs.plan as any)?.nodes)
    .map((e) => {
      const p = e.attrs.plan as any;
      return {
        id: e.event_id,
        project_id: e.project_id,
        root: p.root,
        ts: e.ts,
        event_id: e.event_id,
        source: e.attrs.source ?? p.source ?? null,
        nodes: p.nodes,
        reason: String(
          e.attrs.change_reason ?? p.change_reason ?? "原因未记录",
        ),
      };
    })
    .sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
}
export function planChanges(versions: PlanVersion[]) {
  const previous = new Map<string, PlanVersion>(),
    changes: any[] = [];
  for (const v of versions) {
    const k = v.project_id + "/" + v.root,
      prev = previous.get(k);
    if (prev) {
      const before = indexedNodes(prev.nodes, v.root, v.project_id),
        after = indexedNodes(v.nodes, v.root, v.project_id);
      for (const key of new Set([...before.keys(), ...after.keys()])) {
        const a = before.get(key),
          b = after.get(key);
        if (!a || !b) {
          changes.push({
            id: `${v.id}/${key}`,
            project_id: v.project_id,
            key,
            type: a ? "removed" : "added",
            field: "node",
            before: a ?? null,
            after: b ?? null,
            ts: v.ts,
            event_id: v.event_id,
            source: b?.source ?? a?.source,
            reason: v.reason,
          });
          continue;
        }
        for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
          if (["source", "id", "parent", "level"].includes(field)) continue;
          if (
            JSON.stringify(a[field] ?? null) !==
            JSON.stringify(b[field] ?? null)
          )
            changes.push({
              id: `${v.id}/${key}/${field}`,
              project_id: v.project_id,
              key,
              type: "changed",
              field,
              before: a[field] ?? null,
              after: b[field] ?? null,
              ts: v.ts,
              event_id: v.event_id,
              source: b.source,
              reason: v.reason,
            });
        }
      }
    }
    previous.set(k, v);
  }
  return changes;
}
const coverage = (measured: number, total: number) => ({
  measured,
  total,
  ratio: total ? measured / total : null,
});
function quantile(values: number[], p: number) {
  if (!values.length) return null;
  const x = [...values].sort((a, b) => a - b);
  return x[Math.max(0, Math.ceil(x.length * p) - 1)];
}
export function buildInsights(
  events: TelemetryEvent[],
  records: RecordEntry[] = [],
  q = new URLSearchParams(),
) {
  const project = q.get("project") ?? q.get("project_id");
  const scope = events.filter(
    (e) =>
      (!project || e.project_id === project) &&
      (!q.get("until") || Date.parse(e.ts) < Date.parse(q.get("until")!)),
  );
  const versions = planVersions(scope),
    first = new Map<string, PlanVersion>(),
    latest = new Map<string, PlanVersion>();
  for (const v of versions) {
    const k = v.project_id + "/" + v.root;
    if (!first.has(k)) first.set(k, v);
    latest.set(k, v);
  }
  const filtered = filterEvents(scope, q),
    turns = filtered.filter((e) => e.event_type === "turn_complete");
  const tasks: any[] = [];
  // Preserve attributed historical work even when its plan snapshot is absent.
  for (const e of scope) {
    for (const ref of taskRefs(e)) {
      const parts = ref.split("/");
      if (parts.length !== 4) continue;
      const [p, epic, sprint, task] = parts;
      const root = p + "/" + epic;
      let v = latest.get(root);
      if (!v) {
        v = {
          id: "",
          project_id: p,
          root: epic,
          ts: e.ts,
          event_id: "",
          source: null,
          nodes: [],
          reason: "计划未同步",
        };
        latest.set(root, v);
      }
      const keys = indexedNodes(v.nodes, epic, p);
      if (
        !keys.has(ref) &&
        !versions.some(
          (p) =>
            p.project_id === v!.project_id &&
            p.root === epic &&
            indexedNodes(p.nodes, epic, p.project_id).has(ref),
        )
      ) {
        v = {
          ...v,
          nodes: [
            ...v.nodes,
            {
              level: "T",
              id: task,
              parent: sprint,
              name: e.attrs.task_name ?? "",
              status: "",
              estimate_tokens: [0, 0],
              source: {},
            },
          ],
        };
        latest.set(root, v);
      }
    }
  }

  for (const [root, v] of latest) {
    const baseline = indexedNodes(
      first.get(root)?.nodes ?? [],
      v.root,
      v.project_id,
    );
    for (const [key, n] of indexedNodes(v.nodes, v.root, v.project_id)) {
      if (n.level !== "T") continue;
      const own = turns.filter((e) => {
        const refs = taskRefs(e);
        return refs.length === 1 && refs[0] === key;
      });
      const tokens = own.map(turnTokens).filter((x): x is number => x !== null);
      const lifetimeTurns = scope.filter(
        (e) =>
          e.event_type === "turn_complete" &&
          taskRefs(e).length === 1 &&
          taskRefs(e)[0] === key,
      );
      const lifetimeMeasured = lifetimeTurns
        .map(turnTokens)
        .filter((x): x is number => x !== null);
      const lifetimeTokens = lifetimeMeasured.length
        ? lifetimeMeasured.reduce((a, b) => a + b, 0)
        : null;
      const approved = records
        .filter(
          (r) =>
            r.kind === "baseline" &&
            r.project_id === v.project_id &&
            r.data.root === v.root &&
            r.data.approved === true,
        )
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at))
        .at(-1);
      const approvedVersion = versions.find(
        (p) => p.event_id === approved?.data.plan_event_id,
      );
      const approvedNode = approvedVersion
        ? indexedNodes(approvedVersion.nodes, v.root, v.project_id).get(key)
        : null;
      const estimate = n.estimate_tokens ?? [0, 0];
      const actual = tokens.length ? tokens.reduce((a, b) => a + b, 0) : null;
      const source = n.source ?? {};
      const projectConfig = records.find(
        (r) => r.kind === "project" && r.id === v.project_id,
      )?.data;
      const normalizedRepo = (url: string) => url.replace(/\.git$/, "").replace(/\/$/, "");
      const repository = projectConfig?.repositories?.find((r: any) => r.id === source.repository_id || (source.repo_url && r.base_url && r.repository && normalizedRepo(source.repo_url) === normalizedRepo(r.base_url + "/" + r.repository)));
      const branch = repository?.default_branch ?? source.default_branch ?? "main";
      const artifacts = records.filter((r) => {
        if (r.kind !== "artifact" || r.project_id !== v.project_id) return false;
        const correction = records.filter((l) => l.kind === "link" && l.project_id === v.project_id && l.data.artifact_id === r.id)
          .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.id.localeCompare(b.id)).at(-1);
        const refs = correction ? correction.data.task_refs ?? [correction.data.task_key] : r.data.task_refs ?? [];
        return refs.includes(key);
      });
      const taskEvents = filtered.filter((e) => taskRefs(e).includes(key));
      const ac = taskEvents.filter(
        (e) => e.event_type === "verification" && e.attrs.kind === "ac",
      );
      const starts = taskEvents
        .filter((e) => e.event_type === "story_start")
        .map((e) => Date.parse(e.ts));
      const end = taskEvents
        .filter((e) => e.event_type === "story_complete")
        .map((e) => Date.parse(e.ts));
      const lead =
        starts.length && end.length && Math.max(...end) >= Math.min(...starts)
          ? (Math.max(...end) - Math.min(...starts)) / 3600000
          : null;
      tasks.push({
        key,
        task_key: key,
        project_id: v.project_id,
        epic: v.root,
        sprint: n.parent,
        task: n.id,
        id: n.id,
        name: n.name ?? "",
        status: n.status ?? "未开始",
        category: n.category ?? "",
        deps: n.deps ?? [],
        estimate_tokens: estimate,
        baseline_tokens: baseline.get(key)?.estimate_tokens ?? null,
        approved_baseline_tokens: approvedNode?.estimate_tokens ?? null,
        actual_tokens: actual,
        lifetime_tokens: lifetimeTokens,
        lifetime_token_coverage: coverage(
          lifetimeMeasured.length,
          lifetimeTurns.length,
        ),
        token_coverage: coverage(tokens.length, own.length),
        turns: own.length,
        budget_status:
          lifetimeTokens === null || !estimate[1]
            ? "unknown"
            : lifetimeTokens > estimate[1]
              ? "over"
              : lifetimeMeasured.length !== lifetimeTurns.length
                ? "unknown"
                : lifetimeTokens < estimate[0]
                  ? "below"
                  : "within",
        deviation_tokens:
          lifetimeTokens !== null && estimate[1]
            ? lifetimeTokens - estimate[1]
            : null,
        source,
        source_url: sourceUrl(source, branch),
        current_source_url: sourceUrl({ ...source, commit: branch }, branch),
        planned_start: n.planned_start ?? null,
        planned_end: n.planned_end ?? null,
        plan_event_id: v.event_id,
        lead_hours: lead,
        artifacts: artifacts.map((r) => ({ id: r.id, ...r.data })),
        events: taskEvents.map((e) => e.event_id),
        evidence_warnings: [
          ...(n.status === "已完成" && !ac.some((e) => e.outcome === "ok")
            ? ["已完成但缺少 AC 通过证据"]
            : []),
          ...(artifacts.some((r) =>
            ["failed", "failure"].includes(r.data.state),
          )
            ? ["关联 CI 存在失败"]
            : []),
        ],
      });
    }
  }
  const taskFilter = tasks.filter(
    (t) =>
      (!q.get("status") || t.status === q.get("status")) &&
      (!q.get("epic") || t.epic === q.get("epic")) &&
      (!q.get("sprint") || t.sprint === q.get("sprint")) &&
      (!q.get("task") || t.task === q.get("task")) &&
      (!q.get("task_key") || t.key === q.get("task_key")) &&
      (!q.get("q") ||
        JSON.stringify(t).toLowerCase().includes(q.get("q")!.toLowerCase())),
  );
  const measured = turns.map(turnTokens).filter((x): x is number => x !== null);
  const ac = filtered.filter(
    (e) => e.event_type === "verification" && e.attrs.kind === "ac",
  );
  const firstAc = new Map<string, TelemetryEvent>();
  for (const e of scope
    .filter(
      (e) =>
        e.event_type === "verification" &&
        e.attrs.kind === "ac" &&
        ["ok", "fail"].includes(e.outcome ?? ""),
    )
    .sort((a, b) => a.ts.localeCompare(b.ts))) {
    const k =
      taskRefs(e)[0] ??
      (e.attrs.story ? `${e.project_id}/${e.attrs.story}` : null);
    if (k && !firstAc.has(k)) firstAc.set(k, e);
  }
  const filteredIds = new Set(filtered.map((e) => e.event_id));
  const acFirst = [...firstAc.values()].filter((e) =>
    filteredIds.has(e.event_id),
  );
  const tokens = measured.length ? measured.reduce((a, b) => a + b, 0) : null;
  const completed = taskFilter.filter((t) => t.status === "已完成").length;
  const completionKeys = new Set(
    filtered.filter((e) => e.event_type === "story_complete").flatMap(taskRefs),
  );
  const costCohort = taskFilter.filter(
    (t) =>
      t.status === "已完成" && (!q.get("since") || completionKeys.has(t.key)),
  );
  const cohortKnown =
    costCohort.length > 0 &&
    costCohort.every(
      (t) =>
        t.lifetime_tokens !== null && t.lifetime_token_coverage.ratio === 1,
    );
  const cohortCost = cohortKnown
    ? costCohort.reduce((sum, t) => sum + t.lifetime_tokens, 0)
    : null;
  const leads = taskFilter
    .map((t) => t.lead_hours)
    .filter((x): x is number => x !== null);
  const unallocated = turns
    .filter((e) => taskRefs(e).length !== 1)
    .map(turnTokens)
    .filter((x): x is number => x !== null);
  const projects = [
    ...new Set([
      ...scope.map((e) => e.project_id),
      ...records.filter((r) => r.kind === "project").map((r) => r.id),
    ]),
  ]
    .filter((p) => !project || p === project)
    .map((id) => {
      const ts = tasks.filter((t) => t.project_id === id);
      const es = turns.filter((e) => e.project_id === id);
      const ns = es.map(turnTokens).filter((x): x is number => x !== null);
      return {
        id,
        name:
          records.find((r) => r.kind === "project" && r.id === id)?.data.name ??
          id,
        tasks: ts.length,
        completed_tasks: ts.filter((t) => t.status === "已完成").length,
        tokens: ns.length ? ns.reduce((a, b) => a + b, 0) : null,
        turns: es.length,
        last_event: scope.filter((e) => e.project_id === id).at(-1)?.ts ?? null,
      };
    });
  return {
    metric_version: METRIC_VERSION,
    generated_at: new Date().toISOString(),
    summary: {
      projects: projects.length,
      total_tasks: taskFilter.length,
      completed_tasks: completed,
      verified_tasks: taskFilter.filter((t) => t.status === "已验证").length,
      blocked_tasks: taskFilter.filter((t) => t.status === "阻塞").length,
      completion_rate: taskFilter.length ? completed / taskFilter.length : null,
      tokens,
      unallocated_tokens: unallocated.length
        ? unallocated.reduce((a, b) => a + b, 0)
        : null,
      turns: turns.length,
      sessions: new Set(turns.map((e) => e.attrs.session_id).filter(Boolean))
        .size,
      ac_first_pass: {
        passed: acFirst.filter((e) => e.outcome === "ok").length,
        total: acFirst.length,
        ratio: acFirst.length
          ? acFirst.filter((e) => e.outcome === "ok").length / acFirst.length
          : null,
      },
      lead_time: {
        count: leads.length,
        p50_hours: quantile(leads, 0.5),
        p90_hours: quantile(leads, 0.9),
      },
      completed_cost_cohort: costCohort.length,
      tokens_per_completed_task:
        cohortCost !== null ? cohortCost / costCohort.length : null,
    },
    coverage: {
      token_usage: coverage(measured.length, turns.length),
      task_attribution: coverage(
        turns.filter((e) => taskRefs(e).length === 1).length,
        turns.length,
      ),
      model_version: coverage(
        turns.filter((e) => eventRow(e).model).length,
        turns.length,
      ),
      tool_capture: coverage(
        turns.filter(
          (e) =>
            Array.isArray(e.attrs.mcp_tools) ||
            Array.isArray(e.attrs.tool_calls),
        ).length,
        turns.length,
      ),
    },
    projects,
    diagnostics: [
      ...(turns.some(e => taskRefs(e).length !== 1) ? [{
        code: "task_attribution_missing", title: "任务归因不完整",
        message: `${turns.filter(e => taskRefs(e).length !== 1).length} / ${turns.length} 个回合未唯一归因；${unallocated.reduce((a,b)=>a+b,0)} 个已记录 Token 未分配到 Task。检查归因标记与 Stop hook 时序，不按比例摊分。`,
      }] : []),
      ...(measured.length < turns.length ? [{
        code: "token_usage_missing", title: "部分回合未采集用量",
        message: `${turns.length-measured.length} / ${turns.length} 个回合缺少真实 Token 增量；已记录总量不是完整消耗。`,
      }] : []),
      ...(taskFilter.some(t=>!t.estimate_tokens?.[1]) ? [{
        code: "task_budget_missing", title: "Task 未设置预算基线",
        message: `${taskFilter.filter(t=>!t.estimate_tokens?.[1]).length} / ${taskFilter.length} 个 Task 没有预算区间。Epic 终止契约的预算上限不自动分摊给 Task，预算信号保持未知。`,
      }] : []),
    ],
    tasks: taskFilter,
    plans: versions,
    changes: planChanges(versions),
    definitions: {
      completion: "仅计划状态已完成；已验证独立统计。",
      tokens: "仅回合增量；累计用量不当作增量，缺失为未知。",
      lead_time: "明确开始至完成的自然历时，非人工工时。",
      attribution: "仅明确单任务归因可分配消耗，多任务共同消耗不重复分配。",
      comparison: "真实项目趋势不能单独证明版本变更造成改善。",
    },
  };
}
