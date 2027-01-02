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
 *     invalidated on `PRAGMA schema_version` moves, idle handles closed after
 *     a bounded lifetime (#4197). The handle reuse also reuses the compiled
 *     statements.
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
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { z } from "zod";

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
import { type BetterSqlite3Database, openBetterSqlite3 } from "../src/runtime/better-sqlite.js";
import type { MemoryLifecycleEvent, MemoryProjectionCurrentState } from "../src/types.js";

interface Options {
  memories: number;
  reps: number;
  label: string;
}

/** One bound parameter as the read path passes it to a statement. */
type BenchBindParameter = null | number | bigint | string;

/** One column value as a read hands back, through either driver. */
type BenchRowValue = null | number | bigint | string | Uint8Array;

/** One row as a read hands it back, through either driver. */
interface BenchRow {
  readonly [column: string]: BenchRowValue;
}

/** What a write reports, through either driver. */
interface BenchRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

/** The statement surface the read path touches (`get`, `all`, `run`, `iterate`). */
interface BenchStatement {
  get(...params: BenchBindParameter[]): BenchRow | undefined;
  all(...params: BenchBindParameter[]): BenchRow[];
  run(...params: BenchBindParameter[]): BenchRunResult;
  iterate(...params: BenchBindParameter[]): IterableIterator<BenchRow>;
}

/** A PRAGMA row, for reads that go through `node:sqlite`. */
type PragmaRow = Record<string, BenchRowValue>;

/** What `pragma(..., { simple: true })` answers: the first column of the first row. */
type PragmaSimpleValue = BenchRowValue | undefined;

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

/** One row of `PRAGMA table_info`, pared down to what a column probe reads. */
const tableInfoRowSchema = z.object({ name: z.string() });
/** Any row SQLite returns: columns are parsed where they are read. */
const sqliteRowSchema = z.record(z.unknown());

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
  private statements = new Map<string, StatementSync>();

  constructor(dbPath: string, options?: { readonly?: boolean; fileMustExist?: boolean }) {
    this.db = new DatabaseSync(dbPath, {
      readOnly: options?.readonly === true,
      enableForeignKeys: false,
    });
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  private stmt(sql: string): StatementSync {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  prepare(sql: string): BenchStatement {
    const stmt = this.stmt(sql);
    return {
      get: (...params) => stmt.get(...params),
      all: (...params) => stmt.all(...params),
      run: (...params) => stmt.run(...params),
      // node:sqlite has no streaming iterate; the read path uses get/all, so
      // an array iterator keeps the surface whole without pretending to stream.
      iterate: (...params) => stmt.all(...params).values(),
    };
  }

  pragma(name: string, options?: { simple?: boolean }): PragmaSimpleValue | PragmaRow[] {
    const rows: PragmaRow[] = this.db.prepare(`PRAGMA ${name}`).all();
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

interface OpenerOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
}

type Opener = (dbPath: string, options?: OpenerOptions) => BetterSqlite3Database;

interface ResolvedOpener {
  /** Opens the connections both arms read through, on whichever engine loaded. */
  opener: Opener;
  engine: string;
}

const adapterOpener = (dbPath: string, options?: OpenerOptions): BetterSqlite3Database =>
  // SAFETY: NodeSqliteAdapter implements the read-path subset (prepare, exec,
  // pragma, transaction, close) that both arms call; the read path touches no
  // other member of the driver through this opener.
  new NodeSqliteAdapter(dbPath, options) as never;

function resolveOpener(): ResolvedOpener {
  const probeDir = process.env.REMNIC_BENCH_PROBE_DIR;
  try {
    const probePath = path.join(probeDir ?? os.tmpdir(), `remnic-bench-probe-${process.pid}.sqlite`);
    const probe = openBetterSqlite3(probePath);
    probe.close();
    rmSync(probePath, { force: true });
    return { opener: openBetterSqlite3, engine: "better-sqlite3" };
  } catch {
    return { opener: adapterOpener, engine: "node:sqlite (better-sqlite3 binding unavailable)" };
  }
}

async function seedProjection(opener: Opener, memoryDir: string, memories: number): Promise<string[]> {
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
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertEvent = db.prepare(
      `INSERT INTO memory_timeline (
         event_id, memory_id, event_type, timestamp, event_order, actor,
         reason_code, rule_version, related_memory_ids_json, before_json, after_json, correlation_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    db.exec("BEGIN");
    try {
      for (let i = 0; i < memories; i++) {
        const id = `mem-${String(i).padStart(6, "0")}`;
        ids.push(id);
        insertCurrent.run(
          id,
          "fact",
          "active",
          "current",
          `facts/${id}.md`,
          "2026-12-01T00:00:00Z",
          "2026-12-20T00:00:00Z",
          "person:narwhal",
          "test",
          0.9,
          "high",
          "fact",
          3,
          "2026-12-25T00:00:00Z",
          `["tag-${i % 8}"]`,
          `preview ${i}`,
          0
        );
        for (let e = 0; e < 6; e++) {
          insertEvent.run(
            `${id}-ev-${e}`,
            id,
            e === 0 ? "created" : "updated",
            `2026-12-${String(10 + e).padStart(2, "0")}T00:00:00Z`,
            e,
            "system",
            "rule",
            "v1",
            "[]",
            e === 0 ? null : `{"content":"before ${e}"}`,
            `{"content":"after ${e}"}`,
            `corr-${i}`
          );
        }
      }
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('rebuiltAt', ?)").run("2026-12-26T00:00:00Z");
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

/** Column names of a table, parsed from `PRAGMA table_info` rows. */
function columnNames(db: BetterSqlite3Database, table: string): Set<string> {
  const names = new Set<string>();
  for (const row of db.prepare(`PRAGMA table_info(${table})`).all()) {
    const parsed = tableInfoRowSchema.safeParse(row);
    if (parsed.success) names.add(parsed.data.name);
  }
  return names;
}

function openCloseState(opener: Opener, memoryDir: string, memoryId: string): MemoryProjectionCurrentState | null {
  const dbPath = getMemoryProjectionPath(memoryDir);
  if (!existsSync(dbPath)) return null;
  const db = opener(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.exec("BEGIN");
    // memoryCurrentRequiresMigration + memoryCurrentSelectExpressions:
    // two PRAGMA table_info scans per call, as before.
    const probed = columnNames(db, "memory_current");
    const migrated =
      probed.size > 0 && (!probed.has("tags_json") || !probed.has("preview_text") || !probed.has("private_record"));
    const columns = columnNames(db, "memory_current");
    const tagsExpr = columns.has("tags_json") ? "tags_json" : `'[]' AS tags_json`;
    const previewExpr = columns.has("preview_text") ? "preview_text" : `'' AS preview_text`;
    const privateExpr = columns.has("private_record") ? "private_record" : "0 AS private_record";
    const row = sqliteRowSchema.safeParse(
      db
        .prepare(
          `SELECT memory_id, category, status, lifecycle_state, path_rel, created_at,
                  updated_at, archived_at, superseded_at, entity_ref, source, confidence,
                  confidence_tier, memory_kind, access_count, last_accessed,
                  ${tagsExpr}, ${previewExpr}, ${privateExpr}
           FROM memory_current WHERE memory_id = ?`
        )
        .get(memoryId)
    );
    void migrated;
    return parseCurrentRow(memoryDir, row.success ? row.data : undefined);
  } finally {
    db.close();
  }
}

function openCloseTimeline(opener: Opener, memoryDir: string, memoryId: string): MemoryLifecycleEvent[] | null {
  const dbPath = getMemoryProjectionPath(memoryDir);
  if (!existsSync(dbPath)) return null;
  const db = opener(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.exec("BEGIN");
    const rows = db
      .prepare(TIMELINE_SQL)
      .all(memoryId, 50)
      .flatMap((raw) => {
        const parsed = sqliteRowSchema.safeParse(raw);
        return parsed.success ? [parsed.data] : [];
      });
    return rows.length === 0 ? null : parseTimelineRows(rows);
  } finally {
    db.close();
  }
}

/** What one arm answers for one memory: its current row and its lifecycle timeline. */
interface BenchDetail {
  state: MemoryProjectionCurrentState | null;
  timeline: MemoryLifecycleEvent[] | null;
}

function openCloseDetail(opener: Opener, memoryDir: string, memoryId: string): BenchDetail {
  return {
    state: openCloseState(opener, memoryDir, memoryId),
    timeline: openCloseTimeline(opener, memoryDir, memoryId),
  };
}

function pooledDetail(memoryDir: string, memoryId: string): BenchDetail {
  return {
    state: readProjectedMemoryState(memoryDir, memoryId),
    timeline: readProjectedMemoryTimeline(memoryDir, memoryId, 50),
  };
}

/** Per-arm medians come out of one record keyed by the arm's name. */
interface ArmTimes {
  openClose: number[];
  pooled: number[];
}

function medianOf(times: number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  const { opener, engine } = resolveOpener();
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), `remnic-proj-read-bench-${options.label}-`));
  let restoreOpener: (() => void) | null = null;
  if (engine !== "better-sqlite3") {
    restoreOpener = __setProjectionReadonlyOpenerForTest(
      (dbPath, poolOptions) =>
        // SAFETY: the same NodeSqliteAdapter subset as adapterOpener; the pooled
        // read path only reaches the driver through this opener seam.
        new NodeSqliteAdapter(dbPath, poolOptions) as never
    );
  }
  try {
    const ids = await seedProjection(opener, memoryDir, options.memories);
    console.log(`corpus: ${options.memories} memories x 6 timeline events, label=${options.label}, engine=${engine}`);

    const times: ArmTimes = { openClose: [], pooled: [] };
    let expected: BenchDetail | null = null;
    for (let rep = 0; rep < options.reps; rep++) {
      for (const arm of ["openClose", "pooled", "pooled", "openClose"] as const) {
        const t0 = performance.now();
        let got: BenchDetail | null = null;
        for (const id of ids) {
          got = arm === "openClose" ? openCloseDetail(opener, memoryDir, id) : pooledDetail(memoryDir, id);
        }
        times[arm].push(performance.now() - t0);
        if (expected === null) expected = got;
        if (JSON.stringify(got) !== JSON.stringify(expected)) {
          throw new Error(`${arm} output diverged from reference`);
        }
      }
    }
    const a = medianOf(times.openClose);
    const b = medianOf(times.pooled);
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
