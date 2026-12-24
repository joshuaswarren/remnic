import { closeSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { throwIfAborted } from "./abort-error.js";
import { isRecord } from "./store-contract.js";
import { TimeSlice } from "./time-slice.js";
import type { MemoryProjectionCurrentState } from "./types.js";
import {
  getMemoryProjectionPath,
  memoryCurrentSelectExpressions,
  openProjectionReadonly,
  parseCurrentRow,
} from "./memory-projection-store.js";
import { createProjectedPathResolver } from "./projected-memory-path.js";
import type { BetterSqlite3Database } from "./runtime/better-sqlite.js";
import { isErrnoCode } from "./utils/errno.js";

export interface ProjectedMemoryStateBatch {
  states: Map<string, MemoryProjectionCurrentState>;
  /** Meta `rebuiltAt`; null when the projection never recorded one. */
  rebuiltAt: string | null;
  /**
   * True only when the writer recorded that `memory_current` covers every active
   * memory (an unscoped rebuild). Projections written before this flag existed,
   * and scoped rebuilds, read as false.
   */
  complete: boolean;
}

/** Ids per statement: one lookup query per chunk instead of one per id. */
const STATE_CHUNK_IDS = 500;

/** The read itself, paused after every chunk so the caller decides whether other work may run in between. */
function* readStateChunks(
  memoryDir: string,
  memoryIds: Iterable<string>,
): Generator<void, ProjectedMemoryStateBatch | null, void> {
  const db = openProjectionReadonly(memoryDir);
  if (!db) return null;
  try {
    const currentSelect = memoryCurrentSelectExpressions(db);
    const select = db.prepare(
      `
        SELECT
          memory_id,
          category,
          status,
          lifecycle_state,
          path_rel,
          created_at,
          updated_at,
          archived_at,
          superseded_at,
          entity_ref,
          source,
          confidence,
          confidence_tier,
          memory_kind,
          access_count,
          last_accessed,
          ${currentSelect.tagsJson},
          ${currentSelect.previewText},
          ${currentSelect.privateRecord}
        FROM memory_current
        WHERE memory_id IN (SELECT value FROM json_each(?))
      `,
    );
    const states = new Map<string, MemoryProjectionCurrentState>();
    const ids = [...memoryIds];
    for (let start = 0; start < ids.length; start += STATE_CHUNK_IDS) {
      if (start > 0) yield;
      // One resolver per chunk: a folder replaced during a pause is resolved again.
      const resolvePath = createProjectedPathResolver(memoryDir);
      for (const row of select.iterate(JSON.stringify(ids.slice(start, start + STATE_CHUNK_IDS)))) {
        const state = parseCurrentRow(memoryDir, isRecord(row) ? row : undefined, resolvePath);
        if (state) states.set(state.memoryId, state);
      }
    }
    const meta = new Map<string, unknown>(
      (db.prepare("SELECT key, value FROM meta WHERE key IN ('rebuiltAt', 'complete')").all() as Array<{
        key: string;
        value: unknown;
      }>).map((row) => [row.key, row.value]),
    );
    const rebuiltAt = meta.get("rebuiltAt");
    return {
      states,
      rebuiltAt: typeof rebuiltAt === "string" ? rebuiltAt : null,
      complete: meta.get("complete") === "true",
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * Read many current-state rows over ONE readonly connection, plus the meta the
 * recall path needs to decide whether the index can be trusted. Ids absent from
 * `memory_current` are simply missing from the map. Null means the projection
 * could not be opened or read.
 */
export function readProjectedMemoryStates(
  memoryDir: string,
  memoryIds: Iterable<string>,
): ProjectedMemoryStateBatch | null {
  const chunks = readStateChunks(memoryDir, memoryIds);
  let step = chunks.next();
  while (!step.done) step = chunks.next();
  return step.value;
}

/**
 * `readProjectedMemoryStates` for thousands of ids: other requests run between
 * chunks. The projection holds no lock in between, so a write that lands midway
 * is seen by the later chunks only, as it was when every id had its own query.
 */
export async function readProjectedMemoryStatesInSlices(
  memoryDir: string,
  memoryIds: Iterable<string>,
  abortSignal?: AbortSignal,
): Promise<ProjectedMemoryStateBatch | null> {
  const slice = new TimeSlice(abortSignal);
  const chunks = readStateChunks(memoryDir, memoryIds);
  try {
    let step = chunks.next();
    while (!step.done) {
      if (slice.due()) await slice.pause();
      throwIfAborted(abortSignal, "projected state read aborted");
      step = chunks.next();
    }
    return step.value;
  } finally {
    // Closes the database when the read stopped early.
    chunks.return(null);
  }
}

/** Bounded in-process memo for the projected path census (see readProjectedMemoryPaths). */
const PROJECTED_PATH_CENSUS_MAX_ENTRIES = 8;
type ProjectedPathCensusEntry = { token: string; paths: Set<string> };
const projectedPathCensuses = new Map<string, ProjectedPathCensusEntry>();

// Filesystem clocks can round mtime: two same-size commits inside one tick share
// a stamp. Only memoize a census taken from a stamp older than the coarsest tick
// we expect to observe; a recently-written database re-reads until it settles.
const PROJECTED_PATH_CENSUS_SETTLE_MS = 2_000;

const PROJECTED_PATH_PAGE_ROWS = 2_000;

// SQLite keeps the header of the WAL index twice at the start of `-shm` and
// rewrites both copies when a commit becomes visible to other connections.
const WAL_INDEX_HEADER_BYTES = 48;
/** The byte of that header that is non-zero once the header has been written. */
const WAL_INDEX_IS_INIT_OFFSET = 12;

/**
 * `absent`: there is no `-shm` file. `unstable`: the header cannot be trusted
 * now, because it is not written yet, half written, or unreadable.
 */
type WalIndexHeader = { state: "absent" } | { state: "unstable" } | { state: "written"; hex: string };

function readWalIndexHeader(shmPath: string): WalIndexHeader {
  let fd: number;
  try {
    fd = openSync(shmPath, "r");
  } catch (err) {
    return { state: isErrnoCode(err, "ENOENT") ? "absent" : "unstable" };
  }
  try {
    const copies = Buffer.alloc(WAL_INDEX_HEADER_BYTES * 2);
    if (readSync(fd, copies, 0, copies.length, 0) < copies.length) return { state: "unstable" };
    const header = copies.subarray(0, WAL_INDEX_HEADER_BYTES);
    if (header[WAL_INDEX_IS_INIT_OFFSET] === 0 || !header.equals(copies.subarray(WAL_INDEX_HEADER_BYTES))) {
      return { state: "unstable" };
    }
    return { state: "written", hex: header.toString("hex") };
  } catch {
    return { state: "unstable" };
  } finally {
    closeSync(fd);
  }
}

export function __forgetProjectedPathCensusesForTest(): void {
  projectedPathCensuses.clear();
}

/** A relative path that `path.resolve` would only append: no empty, `.` or `..` segment. */
function isPlainRelativePath(relative: string): boolean {
  const bounded = `/${relative}/`;
  return path.sep === "/" && !bounded.includes("//") && !bounded.includes("/./") && !bounded.includes("/../");
}

interface ProjectionCensusToken {
  token: string;
  /** Which file this is. A rebuilt projection is another file. */
  file: number;
  /** False while this state cannot be told from the next one. */
  memoizable: boolean;
}

/**
 * What names one committed state of the projection, read without a connection.
 *
 * In WAL mode a commit is visible once the WAL index header has changed, so the
 * header is part of the token. The frames reach `-wal` before that, which is
 * why the stamp of `-wal` alone would name a state that readers cannot see yet.
 * Without WAL files every commit is in the main file, and its stamp is trusted
 * once it has settled.
 */
function projectionCensusToken(dbPath: string): ProjectionCensusToken | null {
  try {
    const main = statSync(dbPath);
    const header = readWalIndexHeader(`${dbPath}-shm`);
    let wal = "-";
    try {
      const stat = statSync(`${dbPath}-wal`);
      wal = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      // No WAL file.
    }
    const settled = Date.now() - main.mtimeMs > PROJECTED_PATH_CENSUS_SETTLE_MS;
    return {
      file: main.ino,
      token: `${main.ino}:${main.size}:${main.mtimeMs}:${main.ctimeMs}|${wal}|${header.state === "written" ? header.hex : header.state}`,
      memoizable: header.state === "written" || (header.state === "absent" && wal === "-" && settled),
    };
  } catch {
    return null;
  }
}

async function scanProjectedPaths(
  db: BetterSqlite3Database,
  memoryDir: string,
  abortSignal?: AbortSignal,
): Promise<Set<string>> {
  const paths = new Set<string>();
  const base = path.resolve(memoryDir) + path.sep;
  const page = db.prepare("SELECT rowid AS position, CAST(path_rel AS TEXT) AS relative FROM memory_current WHERE rowid > ? ORDER BY rowid LIMIT ?");
  const slice = new TimeSlice(abortSignal);
  for (let after = Number.MIN_SAFE_INTEGER; ; ) {
    // SAFETY: rowid is an integer, and `path_rel` is NOT NULL and cast to text.
    const rows = page.all(after, PROJECTED_PATH_PAGE_ROWS) as Array<{ position: number; relative: string }>;
    for (const { relative } of rows) {
      paths.add(isPlainRelativePath(relative) ? base + relative : path.resolve(memoryDir, relative));
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < PROJECTED_PATH_PAGE_ROWS) break;
    after = last.position;
    if (slice.due()) await slice.pause();
    throwIfAborted(abortSignal, "projected path read aborted");
  }
  return paths;
}

/**
 * Path-only census used to avoid parsing already-projected files during a fallback lookup.
 *
 * The census is memoized per projection database file and revalidated with `stat` of
 * the database file. The harmonic graph rebuilds after every memory write (the corpus
 * version bump), while `memory_current` only changes when the projection is rebuilt or
 * a path row is repaired — so without the memo a write storm re-opened SQLite and
 * scanned every row (hundreds of ms on a 100k+ corpus) synchronously on the main
 * thread for each graph build. The signature is taken before the scan, so a projection
 * write that lands mid-scan cannot be vouched for by the entry that scan produces.
 *
 * No connection is kept between calls. A rebuild replaces the projection only
 * while no other connection is open, so a kept one would stop every rebuild.
 * The memo is checked against `projectionCensusToken` instead, which costs two
 * `stat` calls and one small read. A scan is memoized only when the token was
 * the same before and after it, so a commit that lands during a scan is read
 * again on the next call. The file must also be the one seen before the open:
 * until its first read, a connection does not stop a swap by another process,
 * and would then read the replaced file.
 *
 * The scan runs in short slices, so requests are served while it runs. A row
 * written during a pause may be missing. That is safe: the caller then reads that
 * file itself instead of skipping it. A rebuilt projection is a new file, and this
 * scan keeps reading the one it opened.
 *
 * The returned set is shared memo state: callers must only read it.
 */
export async function readProjectedMemoryPaths(memoryDir: string, abortSignal?: AbortSignal): Promise<Set<string> | null> {
  const dbPath = path.resolve(getMemoryProjectionPath(memoryDir));
  const current = projectionCensusToken(dbPath);
  if (current === null) {
    projectedPathCensuses.delete(dbPath);
    return null;
  }
  const cached = projectedPathCensuses.get(dbPath);
  if (cached !== undefined && cached.token === current.token) {
    // Re-insert to keep the most recently used entry at the tail (bounded LRU).
    projectedPathCensuses.delete(dbPath);
    projectedPathCensuses.set(dbPath, cached);
    return cached.paths;
  }
  const db = openProjectionReadonly(memoryDir);
  if (!db) return null;
  let before: ProjectionCensusToken | null;
  let paths: Set<string>;
  try {
    // The first read makes SQLite open the WAL and its index. A read-only
    // connection leaves both behind when it closes, so the token taken here is
    // the one the next call finds.
    db.pragma("journal_mode");
    before = projectionCensusToken(dbPath);
    paths = await scanProjectedPaths(db, memoryDir, abortSignal);
  } catch {
    throwIfAborted(abortSignal, "projected path read aborted");
    return null;
  } finally {
    db.close();
  }
  const after = projectionCensusToken(dbPath);
  const sameFile = before?.file === current.file;
  if (!sameFile || before === null || after === null || !after.memoizable || before.token !== after.token) {
    projectedPathCensuses.delete(dbPath);
    return paths;
  }
  projectedPathCensuses.set(dbPath, { token: after.token, paths });
  while (projectedPathCensuses.size > PROJECTED_PATH_CENSUS_MAX_ENTRIES) {
    const oldest = projectedPathCensuses.keys().next().value;
    if (oldest === undefined) break;
    projectedPathCensuses.delete(oldest);
  }
  return paths;
}
