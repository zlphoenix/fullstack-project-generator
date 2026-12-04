import { Database } from "bun:sqlite";
export interface RecordEntry {
  kind: string;
  id: string;
  project_id: string;
  revision: number;
  created_at: string;
  updated_at: string;
  data: Record<string, any>;
}
function stable(value: any): string {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + stable(value[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
export class ObservatoryStore {
  private db: Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run(
      `CREATE TABLE IF NOT EXISTS observatory_records(kind TEXT NOT NULL,id TEXT NOT NULL,project_id TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id));CREATE TABLE IF NOT EXISTS observatory_revisions(kind TEXT NOT NULL,id TEXT NOT NULL,project_id TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id,revision));CREATE INDEX IF NOT EXISTS obs_project ON observatory_records(project_id,kind)`,
    );
  }
  put(
    kind: string,
    id: string,
    project_id: string,
    data: Record<string, any>,
  ): RecordEntry {
    if (
      !kind?.trim() ||
      !id?.trim() ||
      !project_id?.trim() ||
      !data ||
      typeof data !== "object" ||
      Array.isArray(data)
    )
      throw new Error("kind, id, project_id and object data required");
    const serialized = stable(data);
    if (serialized.length > 4 * 1024 * 1024)
      throw new Error("record exceeds 4 MiB");
    return this.db.transaction(() => {
      const old = this.get(kind, id);
      if (old && old.project_id !== project_id)
        throw new Error("record belongs to another project");
      if (old && stable(old.data) === serialized) return old;
      const now = new Date().toISOString();
      const next = {
        kind,
        id,
        project_id,
        revision: (old?.revision ?? 0) + 1,
        created_at: old?.created_at ?? now,
        updated_at: now,
        data,
      };
      const params = [
        kind,
        id,
        project_id,
        next.revision,
        next.created_at,
        now,
        serialized,
      ];
      this.db
        .query(
          "INSERT OR REPLACE INTO observatory_records VALUES (?,?,?,?,?,?,?)",
        )
        .run(...params);
      this.db
        .query("INSERT INTO observatory_revisions VALUES (?,?,?,?,?,?,?)")
        .run(...params);
      return next;
    })();
  }
  get(kind: string, id: string): RecordEntry | null {
    return this.decode(
      this.db
        .query("SELECT * FROM observatory_records WHERE kind=? AND id=?")
        .get(kind, id),
    );
  }
  list(kind: string, project?: string): RecordEntry[] {
    return (
      project
        ? this.db
            .query(
              "SELECT * FROM observatory_records WHERE kind=? AND project_id=? ORDER BY updated_at DESC,id",
            )
            .all(kind, project)
        : this.db
            .query(
              "SELECT * FROM observatory_records WHERE kind=? ORDER BY updated_at DESC,id",
            )
            .all(kind)
    ).map((r) => this.decode(r)!);
  }
  history(kind: string, id: string): RecordEntry[] {
    return this.db
      .query(
        "SELECT * FROM observatory_revisions WHERE kind=? AND id=? ORDER BY revision",
      )
      .all(kind, id)
      .map((r) => this.decode(r)!);
  }
  private decode(row: any): RecordEntry | null {
    return row ? { ...row, data: JSON.parse(row.data) } : null;
  }
  close() {
    this.db.close();
  }
}
