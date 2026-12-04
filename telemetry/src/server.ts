// 中心遥测收集器（Bun HTTP 服务）。
// 接收 emit.sh 发来的事件并入库；提供健康检查与即时指标查询。
//
// 启动：bun run src/server.ts
// 环境变量：
//   FPG_TELEMETRY_PORT    监听端口（默认 10000）
//   FPG_TELEMETRY_DB      SQLite 文件路径（默认 ./data/events.db）
//   FPG_TELEMETRY_TOKEN   若设置，则 /events 需带 Authorization: Bearer <token>
import { EventStore } from "./store.ts";
import { validateEvent } from "./schema.ts";
import { buildStats } from "./metrics.ts";
import { renderStatsDashboard } from "./dashboard.ts";
import { ObservatoryStore } from "./observatory-store.ts";
import { createObservatoryHandler } from "./observatory-api.ts";
import { createIntegrationHandler, startIntegrationScheduler } from "./integrations.ts";
import { createImprovementHandler } from "./improvement-api.ts";
import { startReviewScheduler } from "./reviews.ts";
import { join } from "node:path";

const PORT = Number(process.env.FPG_TELEMETRY_PORT ?? 10000);
const DB_PATH = process.env.FPG_TELEMETRY_DB ?? "./data/events.db";
const TOKEN = process.env.FPG_TELEMETRY_TOKEN ?? "";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function authorized(req: Request, token: string): boolean {
  if (!token) return true;
  const h = req.headers.get("authorization") ?? "";
  return h === `Bearer ${token}`;
}

async function readJson(req: Request): Promise<unknown | null> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

export function createTelemetryHandler(store: EventStore, token: string, records = new ObservatoryStore(":memory:")) {
  const handlers = [createObservatoryHandler(store, records, token), createIntegrationHandler(records, token), createImprovementHandler(store, records, token)];
  return async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    for (const handler of handlers) {
      const response = await handler(req);
      if (response) return response;
    }
    const assets: Record<string, [string, string]> = {
      "/": ["index.html", "text/html; charset=utf-8"],
      "/report": ["index.html", "text/html; charset=utf-8"],
      "/observatory/app.js": ["app.js", "text/javascript; charset=utf-8"],
      "/observatory/style.css": ["style.css", "text/css; charset=utf-8"],
    };
    if (req.method === "GET" && assets[url.pathname]) {
      const [name, type] = assets[url.pathname];
      return new Response(Bun.file(join(import.meta.dir, "../web", name)), {headers: {
        "Content-Type": type, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      }});
    }
    if (req.method === "GET" && url.pathname === "/health") {
      return json({ status: "ok", events: store.count() });
    }

    if (req.method === "GET" && url.pathname === "/stats") {
      const project = url.searchParams.get("project") ?? undefined;
      const actor = url.searchParams.get("actor") ?? "anonymous";
      return json(
        buildStats(store.all(project ? { project_id: project } : undefined), {
          actors: { resolveName: (id: string) => store.resolveName(id) },
          prefs: store.getPrefs(actor),
          project,
          viewer: actor,
        }),
      );
    }

    // 度量看板：浏览器打开 http://localhost:10000/report[?project=xxx]
    if (req.method === "GET" && url.pathname === "/legacy") {
      const project = url.searchParams.get("project") ?? undefined;
      const actor = url.searchParams.get("actor") ?? "anonymous";
      const stats = buildStats(store.all(project ? { project_id: project } : undefined), {
        actors: { resolveName: (id: string) => store.resolveName(id) },
        prefs: store.getPrefs(actor),
        project,
        viewer: actor,
      });
      return new Response(renderStatsDashboard(stats), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (req.method === "GET" && url.pathname === "/api/actors") {
      return json(store.listActors());
    }

    if (req.method === "PUT" && url.pathname.startsWith("/api/actors/")) {
      if (!authorized(req, token)) return json({ error: "unauthorized" }, 401);
      const actorId = decodeURIComponent(url.pathname.slice("/api/actors/".length));
      const body = await readJson(req);
      if (typeof body !== "object" || body === null) return json({ error: "invalid json" }, 400);
      const patch = body as { display_name?: unknown; role?: unknown };
      if (typeof patch.display_name === "string" && patch.display_name.trim() === "") {
        return json({ error: "display_name empty" }, 400);
      }
      return json(
        store.upsertActor({
          actor_id: actorId,
          display_name: typeof patch.display_name === "string" ? patch.display_name : undefined,
          role: typeof patch.role === "string" ? patch.role : undefined,
        }),
      );
    }

    if (url.pathname === "/api/prefs") {
      const actor = url.searchParams.get("actor")?.trim() ?? "";
      if (!actor) return json({ error: "missing actor" }, 400);
      if (req.method === "GET") return json(store.getPrefs(actor));
      if (req.method === "PUT") {
        if (!authorized(req, token)) return json({ error: "unauthorized" }, 401);
        const body = await readJson(req);
        if (typeof body !== "object" || body === null) return json({ error: "invalid json" }, 400);
        const patch = body as { watched_projects?: unknown; role_view?: unknown };
        return json(
          store.upsertPrefs(actor, {
            watched_projects: Array.isArray(patch.watched_projects)
              ? patch.watched_projects.filter((item): item is string => typeof item === "string")
              : undefined,
            role_view: typeof patch.role_view === "string" ? patch.role_view : undefined,
          }),
        );
      }
    }

    if (req.method === "POST" && url.pathname === "/events") {
      if (!authorized(req, token)) return json({ error: "unauthorized" }, 401);
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return json({ error: "invalid json" }, 400);
      }
      // 支持单条或批量
      const items = Array.isArray(body) ? body : [body];
      let accepted = 0;
      const rejected: { index: number; errors: string[] }[] = [];
      items.forEach((item, i) => {
        const v = validateEvent(item);
        if (v.ok && v.event) {
          store.insert(v.event);
          accepted++;
        } else {
          rejected.push({ index: i, errors: v.errors });
        }
      });
      return json({ accepted, rejected }, rejected.length && !accepted ? 422 : 202);
    }

    return json({ error: "not found" }, 404);
  };
}

// 确保 DB 目录存在
if (import.meta.main) {
  if (DB_PATH !== ":memory:") {
    const dir = DB_PATH.split("/").slice(0, -1).join("/");
    if (dir) await Bun.$`mkdir -p ${dir}`.quiet().nothrow();
  }

  const store = new EventStore(DB_PATH);
  // Both stores share the configured SQLite file; existing event tables stay intact.
  const records = new ObservatoryStore(process.env.FPG_OBSERVATORY_DB ?? DB_PATH);
  const server = Bun.serve({
    port: PORT,
    hostname: process.env.FPG_TELEMETRY_HOST ?? "127.0.0.1",
    fetch: createTelemetryHandler(store, TOKEN, records),
  });

  const stopSync = startIntegrationScheduler(records);
  const stopReviews = startReviewScheduler(store, records);
  const shutdown = () => { stopSync(); stopReviews(); server.stop(); store.close(); records.close(); process.exit(0); };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  console.log(`[fpg-telemetry] collector listening on http://localhost:${server.port}`);
  console.log(`[fpg-telemetry] db=${DB_PATH} auth=${TOKEN ? "on" : "off"}`);
}
