import type { EventStore } from "./store.ts";
import { ObservatoryStore } from "./observatory-store.ts";
import { buildInsights, filterEvents, eventRow, paginate } from "./insights.ts";
const json = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
const plain = (v: any) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const safeKinds = new Set([
  "note",
  "link",
  "saved_query",
  "baseline",
  "project",
  "artifact",
  "evidence",
  "sync",
  "sync_run",
  "sync_state",
  "review_note",
  "weekly",
  "case",
  "run",
  "decision",
  "action",
]);
function secrets(v: any): boolean {
  if (!v || typeof v !== "object") return false;
  return Object.entries(v).some(
    ([k, x]) =>
      /^(token|password|secret|authorization|access_token|api_key)$/i.test(k) ||
      secrets(x),
  );
}
function validateProject(data: any) {
  if (secrets(data))
    throw new Error(
      "use token_env credential reference, never inline credentials",
    );
  if (data.timezone) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: data.timezone });
    } catch {
      throw new Error("invalid timezone");
    }
  }
  if (data.repositories !== undefined && !Array.isArray(data.repositories))
    throw new Error("repositories must be an array");
  const ids = new Set();
  for (const r of data.repositories ?? []) {
    if (
      !plain(r) ||
      !r.id ||
      ids.has(r.id) ||
      !["gitlab", "github", "local"].includes(r.provider)
    )
      throw new Error("repository requires unique id and supported provider");
    ids.add(r.id);
    if (r.provider !== "local") {
      let u;
      try {
        u = new URL(r.base_url);
      } catch {
        throw new Error("invalid repository base_url");
      }
      if (!["http:", "https:"].includes(u.protocol) || u.username || u.password)
        throw new Error("base_url must be http(s) without credentials");
    }
    if (r.token_env && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(r.token_env))
      throw new Error("invalid token_env");
    if (
      r.document_paths &&
      (!Array.isArray(r.document_paths) ||
        r.document_paths.some(
          (p: any) =>
            typeof p !== "string" ||
            p.startsWith("/") ||
            p.split("/").includes(".."),
        ))
    )
      throw new Error("document_paths must be repository relative paths");
  }
  for (const key of ["sync_interval_minutes", "history_days", "retention_days"])
    if (
      data[key] !== undefined &&
      (!Number.isFinite(data[key]) || data[key] < 0)
    )
      throw new Error(`invalid ${key}`);
}
function csv(items: any[]) {
  const keys = [...new Set(items.flatMap(Object.keys))];
  const cell = (v: any) => {
    let s =
      v === null || v === undefined
        ? ""
        : typeof v === "object"
          ? JSON.stringify(v)
          : String(v);
    if (/^[\s]*[=+@-]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  return new Response(
    [
      keys.map(cell).join(","),
      ...items.map((x) => keys.map((k) => cell(x[k])).join(",")),
    ].join("\r\n"),
    {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="fpg-query.csv"',
        "cache-control": "no-store",
      },
    },
  );
}
export function createObservatoryHandler(
  events: EventStore,
  records: ObservatoryStore,
  token: string,
) {
  return async (req: Request): Promise<Response | null> => {
    const u = new URL(req.url),
      q = u.searchParams,
      path = u.pathname.slice("/api/observatory/".length);
    const owned = [
      "overview",
      "tasks",
      "events",
      "plans",
      "changes",
      "projects",
      "records",
      "history",
    ];
    if (!u.pathname.startsWith("/api/observatory/") || !owned.includes(path))
      return null;
    if (token && req.headers.get("authorization") !== `Bearer ${token}`)
      return json({ error: "unauthorized" }, 401);
    try {
      if (req.method === "GET") {
        if (path === "records") {
          const kind = q.get("kind");
          if (!kind || !safeKinds.has(kind))
            return json({ error: "supported kind required" }, 400);
          const data = records.list(kind, q.get("project") ?? undefined);
          return q.get("format") === "csv"
            ? csv(data)
            : json(paginate(data, q));
        }
        if (path === "history") {
          if (!q.get("kind") || !q.get("id"))
            return json({ error: "kind and id required" }, 400);
          return json({ items: records.history(q.get("kind")!, q.get("id")!) });
        }
        if (path === "projects")
          return json({ items: records.list("project") });
        const source = events.all();
        if (path === "events") {
          const rows = filterEvents(source, q).map(eventRow);
          return q.get("format") === "csv"
            ? csv(rows)
            : json(paginate(rows, q));
        }
        const allRecords = [
          "project",
          "artifact",
          "link",
          "baseline",
          "note",
        ].flatMap((k) => records.list(k));
        const insight = buildInsights(source, allRecords, q);
        if (path === "overview") return json(insight);
        const rows = insight[path as "tasks" | "plans" | "changes"];
        return q.get("format") === "csv" ? csv(rows) : json(paginate(rows, q));
      }
      if (req.method === "POST" || req.method === "PUT") {
        if (!["projects", "records"].includes(path))
          return json({ error: "method not allowed" }, 405);
        let body: any;
        try {
          body = await req.json();
        } catch {
          return json({ error: "invalid JSON" }, 400);
        }
        if (!plain(body) || !plain(body.data))
          return json({ error: "object data required" }, 400);
        const kind = path === "projects" ? "project" : body.kind,
          id = body.id,
          project = path === "projects" ? id : body.project_id;
        if (
          !safeKinds.has(kind) ||
          typeof id !== "string" ||
          !id.trim() ||
          id.length > 512 ||
          typeof project !== "string" ||
          !project.trim()
        )
          return json({ error: "valid kind, id and project_id required" }, 400);
        // Public records API may not bypass specialized acceptance and result validation.
        if (["case", "run", "weekly", "decision", "sync_run", "sync_state"].includes(kind))
          return json({ error: "use specialized improvement endpoint" }, 400);
        if (secrets(body.data))
          return json(
            { error: "inline secrets are not stored; use token_env" },
            400,
          );
        if (kind === "project") validateProject(body.data);
        if (kind === "review_note" && (!["review_id", "facts", "actions"].every(k => typeof body.data[k] === "string" && body.data[k].trim()) || (body.data.hypotheses !== undefined && typeof body.data.hypotheses !== "string"))) return json({error:"review_note requires review_id, facts and actions strings"},400);
        if (
          kind === "baseline" &&
          !events
            .all({ project_id: project })
            .some(
              (e) =>
                e.event_type === "plan_sync" &&
                e.event_id === body.data.plan_event_id &&
                (e.attrs.plan as any)?.root === body.data.root,
            )
        )
          return json(
            {
              error:
                "baseline must reference a plan event in this project/root",
            },
            400,
          );
        if (kind === "link") {
          const refs = body.data.task_refs ?? [body.data.task_key];
          if (
            !Array.isArray(refs) ||
            !refs.length ||
            refs.some(
              (r: any) =>
                typeof r !== "string" ||
                !r.startsWith(project + "/") ||
                !/^.+\/E\d+\/S\d+\/T\d+$/.test(r),
            )
          )
            return json(
              { error: "link requires complete project/E/S/T references" },
              400,
            );
        }
        return json(records.put(kind, id, project, body.data), 201);
      }
      return json({ error: "method not allowed" }, 405);
    } catch (e) {
      return json(
        { error: e instanceof Error ? e.message : "invalid request" },
        400,
      );
    }
  };
}
