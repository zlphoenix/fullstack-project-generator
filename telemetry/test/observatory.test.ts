import { test, expect } from "bun:test";
import { ObservatoryStore } from "../src/observatory-store.ts";
import { queryEvents, buildInsights } from "../src/insights.ts";
import { createObservatoryHandler } from "../src/observatory-api.ts";
import { EventStore } from "../src/store.ts";
import { validateEvent } from "../src/schema.ts";
const ev = (event_type: string, attrs: any = {}, extra: any = {}) =>
  validateEvent({
    event_id: crypto.randomUUID(),
    project_id: "p",
    ts: "2026-10-20T00:00:00Z",
    event_type,
    attrs,
    ...extra,
  }).event!;
const nodes = [
  { level: "E", id: "E001" },
  { level: "S", id: "S001", parent: "E001" },
  {
    level: "T",
    id: "T001",
    parent: "S001",
    name: "Task",
    status: "已验证",
    estimate_tokens: [100, 200],
    source: {
      repo_url: "https://gitlab.example/a/b",
      commit: "abc",
      path: "docs/plan.md",
      line: 12,
    },
  },
];
const plan = (ns: any[], ts: string) =>
  ev("plan_sync", { plan: { root: "E001", nodes: ns } }, { ts });
test("revision history retains changes and identical writes are idempotent", () => {
  const s = new ObservatoryStore(":memory:");
  expect(s.put("note", "n", "p", { reason: "scope" }).revision).toBe(1);
  expect(s.put("note", "n", "p", { reason: "scope" }).revision).toBe(1);
  expect(s.put("note", "n", "p", { reason: "estimate" }).revision).toBe(2);
  expect(s.history("note", "n").map((x) => x.data.reason)).toEqual([
    "scope",
    "estimate",
  ]);
  expect(() => s.put("note", "n", "other", {})).toThrow();
  expect(s.list("note", "other")).toEqual([]);
  s.close();
});
test("cumulative usage stays unknown; task/model filters keep full identity", () => {
  const es = [
    ev("turn_complete", {
      epic: "E001",
      sprint: "S001",
      task: "T001",
      usage: { total_tokens: 900 },
      model: "m1",
    }),
    ev("turn_complete", {
      epic: "E001",
      sprint: "S002",
      task: "T001",
      usage: { turn_total_tokens: 30 },
      model: "m2",
    }),
  ];
  const r = queryEvents(es, new URLSearchParams("task_key=p/E001/S001/T001"));
  expect(r.total).toBe(1);
  expect(r.items[0].tokens).toBeNull();
  expect(queryEvents(es, new URLSearchParams("model=m2")).items[0].tokens).toBe(
    30,
  );
});
test("completion follows plan and budget uses range rather than midpoint", () => {
  const x = buildInsights([
    plan(nodes, "2026-10-19T00:00:00Z"),
    ev("turn_complete", {
      epic: "E001",
      sprint: "S001",
      task: "T001",
      usage: { turn_total_tokens: 160 },
    }),
  ]);
  expect(x.summary.completed_tasks).toBe(0);
  expect(x.summary.verified_tasks).toBe(1);
  expect(x.tasks[0].budget_status).toBe("within");
  expect(x.tasks[0].source_url).toBe(
    "https://gitlab.example/a/b/-/blob/abc/docs/plan.md#L12",
  );
});
test("plan diffs preserve baseline and source event with removals", () => {
  const a = plan(nodes, "2026-10-19T00:00:00Z");
  const b = plan(
    nodes.map((n) =>
      n.level === "T"
        ? {
            ...n,
            name: "Renamed",
            status: "已完成",
            estimate_tokens: [150, 300],
          }
        : n,
    ),
    "2026-10-21T00:00:00Z",
  );
  const x = buildInsights([a, b]);
  expect(x.summary.completed_tasks).toBe(1);
  expect(x.tasks[0].baseline_tokens).toEqual([100, 200]);
  expect(x.changes.find((c) => c.field === "name")?.before).toBe("Task");
  expect(x.changes.find((c) => c.field === "name")?.after).toBe("Renamed");
  expect(x.changes.find((c) => c.field === "name")?.event_id).toBe(b.event_id);
  expect(
    buildInsights([
      a,
      plan(nodes.slice(0, 2), "2026-10-22T00:00:00Z"),
    ]).changes.some((c) => c.type === "removed"),
  ).toBe(true);
});
test("multi-task spend counted once and stays unallocated; unknown differs from zero", () => {
  const x = buildInsights([
    ev("turn_complete", {
      task_refs: ["p/E001/S001/T001", "p/E001/S001/T002"],
      usage: { turn_total_tokens: 99 },
    }),
  ]);
  expect(x.summary.tokens).toBe(99);
  expect(x.summary.unallocated_tokens).toBe(99);
  expect(x.coverage.task_attribution.measured).toBe(0);
  const y = buildInsights([
    ev("turn_complete", { usage: { turn_total_tokens: 0 } }),
    ev("turn_complete"),
  ]);
  expect(y.summary.tokens).toBe(0);
  expect(y.coverage.token_usage).toEqual({ measured: 1, total: 2, ratio: 0.5 });
  expect(y.coverage.tool_capture.measured).toBe(0);
});
test("API protects reads, handles malformed JSON and persists notes", async () => {
  const e = new EventStore(":memory:"),
    s = new ObservatoryStore(":memory:"),
    h = createObservatoryHandler(e, s, "secret");
  const auth = { authorization: "Bearer secret" };
  expect(
    (await h(new Request("http://x/api/observatory/overview")))?.status,
  ).toBe(401);
  expect(
    (
      await h(
        new Request("http://x/api/observatory/records", {
          method: "POST",
          headers: auth,
          body: "{",
        }),
      )
    )?.status,
  ).toBe(400);
  expect(
    (
      await h(
        new Request("http://x/api/observatory/records", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            kind: "note",
            id: "n",
            project_id: "p",
            data: { reason: "change" },
          }),
        }),
      )
    )?.status,
  ).toBe(201);
  expect(
    (
      await (await h(
        new Request("http://x/api/observatory/records?kind=note&project=p", {
          headers: auth,
        }),
      ))!.json()
    ).items[0].data.reason,
  ).toBe("change");
  e.close();
  s.close();
});
test("project configuration rejects inline secrets and unsafe URLs", async () => {
  const e = new EventStore(":memory:"),
    s = new ObservatoryStore(":memory:"),
    h = createObservatoryHandler(e, s, "");
  for (const data of [
    {
      repositories: [
        {
          id: "r",
          provider: "gitlab",
          base_url: "https://gitlab.example",
          token: "leak",
        },
      ],
    },
    {
      repositories: [
        { id: "r", provider: "gitlab", base_url: "javascript:alert(1)" },
      ],
    },
  ])
    expect(
      (
        await h(
          new Request("http://x/api/observatory/projects", {
            method: "POST",
            body: JSON.stringify({ id: "p", data }),
          }),
        )
      )?.status,
    ).toBe(400);
  e.close();
  s.close();
});
test("event queries paginate filtered results and CSV neutralizes formulas", async () => {
  const e = new EventStore(":memory:"),
    s = new ObservatoryStore(":memory:");
  e.insert(
    ev("turn_complete", { model: "m" }, { actor_id: "=cmd", event_id: "a" }),
  );
  e.insert(ev("turn_complete", { model: "n" }, { event_id: "b" }));
  const h = createObservatoryHandler(e, s, "");
  expect(
    (
      await (await h(
        new Request("http://x/api/observatory/events?model=m&page_size=1"),
      ))!.json()
    ).total,
  ).toBe(1);
  expect(
    await (await h(
      new Request("http://x/api/observatory/events?model=m&format=csv"),
    ))!.text(),
  ).toContain("'=cmd");
  expect(await h(new Request("http://x/not-owned"))).toBeNull();
  e.close();
  s.close();
});
test("no-plan attributed work remains discoverable and explicit baseline selection is respected", () => {
  const unknown = buildInsights([
    ev("turn_complete", {
      epic: "E009",
      sprint: "S001",
      task: "T003",
      usage: { turn_total_tokens: 7 },
    }),
  ]);
  expect(unknown.tasks[0].key).toBe("p/E009/S001/T003");
  expect(unknown.tasks[0].status).toBe("");
  expect(unknown.tasks[0].actual_tokens).toBe(7);
  const a = plan(nodes, "2026-10-19T00:00:00Z"),
    b = plan(
      nodes.map((n) =>
        n.level === "T" ? { ...n, estimate_tokens: [150, 300] } : n,
      ),
      "2026-10-21T00:00:00Z",
    );
  const x = buildInsights(
    [a, b],
    [
      {
        kind: "baseline",
        id: "bl",
        project_id: "p",
        revision: 1,
        created_at: "",
        updated_at: "",
        data: { root: "E001", plan_event_id: b.event_id, approved: true },
      },
    ],
  );
  expect(x.tasks[0].approved_baseline_tokens).toEqual([150, 300]);
});
test("manual artifact links resolve task chain and invalid baseline references are rejected", async () => {
  const e = new EventStore(":memory:"),
    s = new ObservatoryStore(":memory:");
  e.insert(plan(nodes, "2026-10-19T00:00:00Z"));
  s.put("artifact", "pr", "p", { type: "merge_request", state: "merged" });
  s.put("link", "l", "p", { task_key: "p/E001/S001/T001", artifact_id: "pr" });
  const h = createObservatoryHandler(e, s, "");
  const x = await (await h(
    new Request("http://x/api/observatory/overview"),
  ))!.json();
  expect(x.tasks[0].artifacts[0].id).toBe("pr");
  expect(
    (
      await h(
        new Request("http://x/api/observatory/records", {
          method: "POST",
          body: JSON.stringify({
            kind: "baseline",
            id: "bad",
            project_id: "p",
            data: { root: "E001", plan_event_id: "missing", approved: true },
          }),
        }),
      )
    )?.status,
  ).toBe(400);
  e.close();
  s.close();
});
test("first AC uses lifetime attempt and incomplete usage cannot certify budget within range", () => {
  const es = [
    plan(nodes, "2026-10-01T00:00:00Z"),
    ev(
      "verification",
      { kind: "ac", epic: "E001", sprint: "S001", task: "T001" },
      { ts: "2026-10-01T01:00:00Z", outcome: "fail" },
    ),
    ev(
      "verification",
      { kind: "ac", epic: "E001", sprint: "S001", task: "T001" },
      { ts: "2026-10-20T00:00:00Z", outcome: "ok" },
    ),
    ev("turn_complete", {
      epic: "E001",
      sprint: "S001",
      task: "T001",
      usage: { turn_total_tokens: 160 },
    }),
    ev("turn_complete", { epic: "E001", sprint: "S001", task: "T001" }),
  ];
  const x = buildInsights(
    es,
    [],
    new URLSearchParams("since=2026-10-19T00:00:00Z"),
  );
  expect(x.summary.ac_first_pass.total).toBe(0);
  expect(x.tasks[0].budget_status).toBe("unknown");
});
test("as-of plan query does not use a future snapshot", () => {
  const a = plan(nodes, "2026-10-19T00:00:00Z"),
    b = plan(
      nodes.map((n) => (n.level === "T" ? { ...n, status: "已完成" } : n)),
      "2026-10-25T00:00:00Z",
    );
  const x = buildInsights(
    [a, b],
    [],
    new URLSearchParams("until=2026-10-22T00:00:00Z"),
  );
  expect(x.summary.completed_tasks).toBe(0);
  expect(x.plans.length).toBe(1);
});
test("historical activity does not resurrect removed planned tasks", () => {
  const x = buildInsights([
    plan(nodes, "2026-10-19T00:00:00Z"),
    ev("turn_complete", {
      epic: "E001",
      sprint: "S001",
      task: "T001",
      usage: { turn_total_tokens: 12 },
    }),
    plan(nodes.slice(0, 2), "2026-10-21T00:00:00Z"),
  ]);
  expect(x.tasks).toEqual([]);
  expect(x.summary.tokens).toBe(12);
});
test("signed project links never expose source credentials", () => {
  const ns = nodes.map((n) =>
    n.level === "T"
      ? {
          ...n,
          source: {
            repo_url: "https://user:password@gitlab.example/a/b",
            commit: "abc",
            path: "docs/plan.md",
          },
        }
      : n,
  );
  expect(
    buildInsights([plan(ns, "2026-10-19T00:00:00Z")]).tasks[0].source_url,
  ).toBeNull();
});
test("budget uses lifetime spend while selected window consumption remains inspectable", () => {
  const x = buildInsights(
    [
      plan(nodes, "2026-10-01T00:00:00Z"),
      ev(
        "turn_complete",
        {
          epic: "E001",
          sprint: "S001",
          task: "T001",
          usage: { turn_total_tokens: 180 },
        },
        { ts: "2026-10-02T00:00:00Z" },
      ),
      ev("turn_complete", {
        epic: "E001",
        sprint: "S001",
        task: "T001",
        usage: { turn_total_tokens: 50 },
      }),
    ],
    [],
    new URLSearchParams("since=2026-10-19T00:00:00Z"),
  );
  expect(x.tasks[0].actual_tokens).toBe(50);
  expect(x.tasks[0].lifetime_tokens).toBe(230);
  expect(x.tasks[0].budget_status).toBe("over");
});
test("cost per delivery uses completed cohort history rather than unrelated current work", () => {
  const done = nodes.map((n) =>
    n.level === "T" ? { ...n, status: "已完成" } : n,
  );
  const x = buildInsights(
    [
      plan(done, "2026-10-19T00:00:00Z"),
      ev(
        "turn_complete",
        {
          epic: "E001",
          sprint: "S001",
          task: "T001",
          usage: { turn_total_tokens: 100 },
        },
        { ts: "2026-10-02T00:00:00Z" },
      ),
      ev("story_complete", { epic: "E001", sprint: "S001", task: "T001" }),
      ev("turn_complete", {
        epic: "E001",
        sprint: "S001",
        task: "T999",
        usage: { turn_total_tokens: 900 },
      }),
    ],
    [],
    new URLSearchParams("since=2026-10-19T00:00:00Z"),
  );
  expect(x.summary.tokens_per_completed_task).toBe(100);
  expect(x.summary.completed_cost_cohort).toBe(1);
});

test('weekly supplemental notes and synchronization diagnostics are available without bypassing specialized records',async()=>{
 const records=new ObservatoryStore(':memory:'),events=new EventStore(':memory:');
 const handler=createObservatoryHandler(events,records,'');
 const request=(path:string,body?:any)=>handler(new Request('http://local/api/observatory/'+path,{method:body?'POST':'GET',...(body?{headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{})}));
 try{
  expect((await request('records?kind=sync_run'))!.status).toBe(200);
  expect((await request('records?kind=sync_state'))!.status).toBe(200);
  const note={kind:'review_note',id:'n',project_id:'p',data:{review_id:'p/2026-10-19',facts:'facts',actions:'action'}};
  expect((await request('records',note))!.status).toBe(201);
  expect((await request('records?kind=review_note&project=p'))!.status).toBe(200);
  expect((await request('records',{...note,id:'bad',data:{facts:'x'}}))!.status).toBe(400);
  expect((await request('records',{kind:'sync_state',id:'x',project_id:'p',data:{}}))!.status).toBe(400);
 }finally{records.close();events.close();}
});

test('task selector narrows plan task rows, even with no matching activity',()=>{
 const result=buildInsights([plan([...nodes,{...nodes[2],id:'T002'}],'2026-10-19T00:00:00Z')],[],new URLSearchParams('task=T001'));
 expect(result.tasks.map(t=>t.task)).toEqual(['T001']);
});

test('manual artifact correction replaces imported links while keeping provenance intact',()=>{
 const records=new ObservatoryStore(':memory:');try{
  const artifact=records.put('artifact','mr','p',{task_refs:['p/E001/S001/T001'],state:'failed'});
  const correction=records.put('link','correction','p',{artifact_id:'mr',task_refs:['p/E001/S001/T002'],source:'manual',reason:'wrong imported task'});
  const result=buildInsights([plan([...nodes,{...nodes[2],id:'T002'}],'2026-10-19T00:00:00Z')],[artifact,correction]);
  expect(result.tasks.find(t=>t.task==='T001')!.artifacts).toHaveLength(0);
  expect(result.tasks.find(t=>t.task==='T002')!.artifacts).toHaveLength(1);
  expect(records.get('artifact','mr')!.data.task_refs).toEqual(['p/E001/S001/T001']);
 }finally{records.close();}
});

test('current plan permalink uses matching repository default branch in multi-repo projects',()=>{
 const r=new ObservatoryStore(':memory:');try{
 const project=r.put('project','p','p',{repositories:[{id:'first',base_url:'https://gitlab.example',repository:'other/repo',default_branch:'wrong'},{id:'match',base_url:'https://gitlab.example',repository:'a/b',default_branch:'develop'}]});
 const result=buildInsights([plan(nodes,'2026-10-19T00:00:00Z')],[project]);expect(result.tasks[0].current_source_url).toBe('https://gitlab.example/a/b/-/blob/develop/docs/plan.md#L12');
 }finally{r.close();}
});

test('overview diagnoses missing attribution, usage and task budget separately',()=>{
 const x=buildInsights([plan(nodes.map(n=>n.level==='T'?{...n,estimate_tokens:[0,0]}:n),'2026-10-19T00:00:00Z'),ev('turn_complete',{usage:{turn_total_tokens:50}}),ev('turn_complete')]);
 expect(x.diagnostics.map(d=>d.code)).toEqual(expect.arrayContaining(['task_attribution_missing','token_usage_missing','task_budget_missing']));
 expect(x.diagnostics.find(d=>d.code==='task_attribution_missing').message).toContain('50');
});
