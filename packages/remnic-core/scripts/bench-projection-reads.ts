/**
 * Projection read-path benchmark.
 *
 * Arms issue the same memory-detail reads (current state + lifecycle timeline
 * per memory) against the same seeded projection file:
 *
 *   - `open-close`: the previous per-call sequence, verbatim — existsSync,
 *     native open, BEGIN, two PRAGMA table_info scans (migration check +
 *     column probe), the prepared SELECT(s), row parse, close. Every call.
 *
 *   - `pooled`: `readProjectedMemoryState` + `readProjectedMemoryTimeline` —
 *     one readonly handle per projection file, released with COMMIT and
 *     re-leased with a fresh BEGIN, schema state memoized per handle and
 *     invalidated on `PRAGMA schema_version` moves. The handle reuse also
 *     reuses the compiled statements.
 *
 * Rounds interleave open-close / pooled / pooled / open-close (ABBA) so cache
 * warmth and clock drift land on both sides evenly. Every round asserts the
 * two arms produce identical rows — a win that reads different data is not a
 * win.
 *
 * The opener prefers better-sqlite3; when its native binding cannot load
 * (e.g. a Node whose ABI predates the build) the same arms run on a
 * `node:sqlite` adapter injected through the readonly-opener test seam, so
 * the measured path is still the production one.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-projection-reads.ts
 *        [--memories=N] [--reps=N] [--label=NAME]
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

import {
  __resetProjectionReadPoolForTest,
  __setProjectionReadonlyOpenerForTest,
  getMemoryProjectionPath,
  initializeMemoryProjectionDb,
  parseCurrentRow,
  parseTimelineRows,
  readProjectedMemoryState,
  readProjectedMemoryTimeline,
} from "../src/memory-projection-store.js";
import { openBetterSqlite3, type BetterSqlite3Database } from "../src/runtime/better-sqlite.js";

interface Options {
  memories: number;
  reps: number;
  label: string;
}

function positiveInt(name: string, value: string | undefined, max: number): number {
  if (value === undefined || value === "") throw new Error(`--${name} needs a value`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`--${name} must be an integer from 1 to ${max}, got "${value}"`);
  }
  return parsed;
}

function parseOptions(argv: string[]): Options {
  const options: Options = { memories: 400, reps: 30, label: "run" };
  for (const arg of argv) {
    const [key, ...rest] = arg.replace(/^--/, "").split("=");
    const value = rest.join("=");
    if (key === "memories") options.memories = positiveInt(key, value, 1_000_000);
    else if (key === "reps") options.reps = positiveInt(key, value, 10_000);
    else if (key === "label") {
      if (value === "") throw new Error("--label needs a value");
      options.label = value;
    } else {
      throw new Error(`unknown flag --${key}`);
    }
  }
  return options;
}

/**
 * The better-sqlite3 surface the read path touches (`prepare` →
 * get/all/iterate/run, `exec`, `pragma(name, {simple})`, `close`), backed by
 * node:sqlite for hosts where the prebuilt binding cannot load.
 */
class NodeSqliteAdapter {
  private db: DatabaseSync;
  // node:sqlite compiles every prepare; better-sqlite3 keeps a per-connection
  // statement cache — mirror it so the pooled-vs-open-close comparison is
  // faithful to the engine the production path actually runs on.
  private statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  constructor(dbPath: string, options?: { readonly?: boolean; fileMustExist?: boolean }) {
    this.db = new DatabaseSync(dbPath, {
      readOnly: options?.readonly === true,
      enableForeignKeys: false,
    });
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  private stmt(sql: string): ReturnType<DatabaseSync["prepare"]> {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  prepare(sql: string) {
    const stmt = this.stmt(sql);
    return {
      get: (...params: unknown[]) => stmt.get(...(params as never[])),
      all: (...params: unknown[]) => stmt.all(...(params as never[])),
      run: (...params: unknown[]) => stmt.run(...(params as never[])),
      iterate: (...params: unknown[]) =>
        (stmt as unknown as { iterate?: (...p: never[]) => Iterable<unknown> }).iterate
          ? (stmt as unknown as { iterate: (...p: never[]) => Iterable<unknown> }).iterate(
              ...(params as never[]),
            )
          : stmt.all(...(params as never[])),
    };
  }

  pragma(name: string, options?: { simple?: boolean }): unknown {
    const rows = this.db.prepare(`PRAGMA ${name}`).all() as Array<Record<string, unknown>>;
    if (options?.simple === true) {
      const first = rows[0];
      return first === undefined ? undefined : Object.values(first)[0];
    }
    return rows;
  }

  transaction(fn: () => void): () => void {
    return () => {
      this.db.exec("BEGIN");
      try {
        fn();
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    };
  }

  close(): void {
    this.db.close();
  }
}

type Opener = (dbPath: string, options?: { readonly?: boolean; fileMustExist?: boolean }) =>
  BetterSqlite3Database;

function resolveOpener(): { opener: Opener; engine: string } {
  const probeDir = process.env.REMNIC_BENCH_PROBE_DIR;
  try {
    const probePath = path.join(probeDir ?? os.tmpdir(), `remnic-bench-probe-${process.pid}.sqlite`);
    const probe = openBetterSqlite3(probePath);
    probe.close();
    rmSync(probePath, { force: true });
    return { opener: openBetterSqlite3 as Opener, engine: "better-sqlite3" };
  } catch {
    return {
      opener: ((dbPath, options) => new NodeSqliteAdapter(dbPath, options)) as unknown as Opener,
      engine: "node:sqlite (better-sqlite3 binding unavailable)",
    };
  }
}

async function seedProjection(
  opener: Opener,
  memoryDir: string,
  memories: number,
): Promise<string[]> {
  const dbPath = getMemoryProjectionPath(memoryDir);
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = opener(dbPath);
  const ids: string[] = [];
  try {
    initializeMemoryProjectionDb(db);
    const insertCurrent = db.prepare(
      `INSERT INTO memory_current (
         memory_id, category, status, lifecycle_state, path_rel, created_at, updated_at,
         entity_ref, source, confidence, confidence_tier, memory_kind,
         access_count, last_accessed, tags_json, preview_text, private_record
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertEvent = db.prepare(
      `INSERT INTO memory_timeline (
         event_id, memory_id, event_type, timestamp, event_order, actor,
         reason_code, rule_version, related_memory_ids_json, before_json, after_json, correlation_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    db.exec("BEGIN");
    try {
      for (let i = 0; i < memories; i++) {
        const id = `mem-${String(i).padStart(6, "0")}`;
        ids.push(id);
        insertCurrent.run(
          id, "fact", "active", "current", `facts/${id}.md`,
          "2026-12-01T00:00:00Z", "2026-12-20T00:00:00Z",
          "person:narwhal", "test", 0.9, "high", "fact",
          3, "2026-12-25T00:00:00Z", `["tag-${i % 8}"]`, `preview ${i}`, 0,
        );
        for (let e = 0; e < 6; e++) {
          insertEvent.run(
            `${id}-ev-${e}`, id, e === 0 ? "created" : "updated",
            `2026-12-${String(10 + e).padStart(2, "0")}T00:00:00Z`, e,
            "system", "rule", "v1", "[]",
            e === 0 ? null : `{"content":"before ${e}"}`, `{"content":"after ${e}"}`,
            `corr-${i}`,
          );
        }
      }
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('rebuiltAt', ?)")
        .run("2026-12-26T00:00:00Z");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
  return ids;
}

// The previous per-call read sequence, verbatim: a fresh readonly open, the
// migration probe, the column probe, the query, row parse, close — per call.
const TIMELINE_SQL = `
  SELECT * FROM (
    SELECT event_id, memory_id, event_type, timestamp, event_order, actor,
           reason_code, rule_version, related_memory_ids_json, before_json,
           after_json, correlation_id
    FROM memory_timeline
    WHERE memory_id = ?
    ORDER BY timestamp DESC, event_order DESC
    LIMIT ?
  )
  ORDER BY timestamp ASC, event_order ASC
`;

function openCloseState(opener: Opener, memoryDir: string, memoryId: string) {
  const dbPath = getMemoryProjectionPath(memoryDir);
  if (!existsSync(dbPath)) return null;
  const db = opener(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.exec("BEGIN");
    // memoryCurrentRequiresMigration + memoryCurrentSelectExpressions:
    // two PRAGMA table_info scans per call, as before.
    const cols1 = new Set(
      (db.prepare("PRAGMA table_info(memory_current)").all() as Array<{ name?: unknown }>)
        .map((row) => row.name),
    );
    const migrated =
      cols1.size > 0 &&
      (!cols1.has("tags_json") || !cols1.has("preview_text") || !cols1.has("private_record"));
    const cols2 = new Set(
      (db.prepare("PRAGMA table_info(memory_current)").all() as Array<{ name?: unknown }>)
        .map((row) => row.name),
    );
    const tagsExpr = cols2.has("tags_json") ? "tags_json" : `'[]' AS tags_json`;
    const previewExpr = cols2.has("preview_text") ? "preview_text" : `'' AS preview_text`;
    const privateExpr = cols2.has("private_record") ? "private_record" : "0 AS private_record";
    const row = db
      .prepare(
        `SELECT memory_id, category, status, lifecycle_state, path_rel, created_at,
                updated_at, archived_at, superseded_at, entity_ref, source, confidence,
                confidence_tier, memory_kind, access_count, last_accessed,
                ${tagsExpr}, ${previewExpr}, ${privateExpr}
         FROM memory_current WHERE memory_id = ?`,
      )
      .get(memoryId) as Record<string, unknown> | undefined;
    void migrated;
    return parseCurrentRow(memoryDir, row);
  } finally {
    db.close();
  }
}

function openCloseTimeline(opener: Opener, memoryDir: string, memoryId: string) {
  const dbPath = getMemoryProjectionPath(memoryDir);
  if (!existsSync(dbPath)) return null;
  const db = opener(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.exec("BEGIN");
    const rows = db
      .prepare(TIMELINE_SQL)
      .all(memoryId, 50) as Array<Record<string, unknown>>;
    return rows.length === 0 ? null : parseTimelineRows(rows);
  } finally {
    db.close();
  }
}

function openCloseDetail(opener: Opener, memoryDir: string, memoryId: string) {
  return {
    state: openCloseState(opener, memoryDir, memoryId),
    timeline: openCloseTimeline(opener, memoryDir, memoryId),
  };
}

function pooledDetail(memoryDir: string, memoryId: string) {
  return {
    state: readProjectedMemoryState(memoryDir, memoryId),
    timeline: readProjectedMemoryTimeline(memoryDir, memoryId, 50),
  };
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  const { opener, engine } = resolveOpener();
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), `remnic-proj-read-bench-${options.label}-`));
  let restoreOpener: (() => void) | null = null;
  if (engine !== "better-sqlite3") {
    restoreOpener = __setProjectionReadonlyOpenerForTest(
      (dbPath, o) => new NodeSqliteAdapter(dbPath, o) as unknown as BetterSqlite3Database,
    );
  }
  try {
    const ids = await seedProjection(opener, memoryDir, options.memories);
    console.log(
      `corpus: ${options.memories} memories x 6 timeline events, label=${options.label}, engine=${engine}`,
    );

    const times: Record<"openClose" | "pooled", number[]> = { openClose: [], pooled: [] };
    let expected: unknown = null;
    for (let rep = 0; rep < options.reps; rep++) {
      for (const arm of ["openClose", "pooled", "pooled", "openClose"] as const) {
        const t0 = performance.now();
        let got: unknown = null;
        for (const id of ids) {
          got =
            arm === "openClose"
              ? openCloseDetail(opener, memoryDir, id)
              : pooledDetail(memoryDir, id);
        }
        times[arm].push(performance.now() - t0);
        if (expected === null) expected = got;
        if (JSON.stringify(got) !== JSON.stringify(expected)) {
          throw new Error(`${arm} output diverged from reference`);
        }
      }
    }
    const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const a = median(times.openClose);
    const b = median(times.pooled);
    console.log(`open-close: ${a.toFixed(1)} ms median / ${options.memories} detail reads`);
    console.log(`pooled    : ${b.toFixed(1)} ms median / ${options.memories} detail reads`);
    console.log(`speedup   : ${(a / b).toFixed(2)}x`);
    return 0;
  } finally {
    restoreOpener?.();
    __resetProjectionReadPoolForTest();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

await main().then((code) => process.exit(code));
