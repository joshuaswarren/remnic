import { statSync } from "node:fs";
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
type ProjectedPathCensusEntry = { signature: string; paths: Set<string> };
const projectedPathCensuses = new Map<string, ProjectedPathCensusEntry>();

// Filesystem clocks can round mtime: two same-size commits inside one tick share
// a stamp. Only memoize a census taken from a stamp older than the coarsest tick
// we expect to observe; a recently-written database re-reads until it settles.
const PROJECTED_PATH_CENSUS_SETTLE_MS = 2_000;

const PROJECTED_PATH_PAGE_ROWS = 2_000;

// WAL census entries hold a persistent read-only connection so `PRAGMA
// data_version` can be the commit token: it changes whenever another
// connection commits, and in WAL mode commits from other processes count
// too. An own-connection write would not bump it, so the memoized
// connection is kept strictly read-only. `borrowers` counts scans in
// flight: a dropped entry closes only when its borrowers drain, so a
// cancelled scan or an inode swap cannot close a connection another
// caller is still paging through.
type WalPathCensusEntry = {
  ino: number;
  dataVersion: number;
  db: BetterSqlite3Database;
  paths: Set<string>;
  borrowers: number;
  dead?: true;
};
const walPathCensuses = new Map<string, WalPathCensusEntry>();

function releaseWalPathCensus(entry: WalPathCensusEntry): void {
  if (--entry.borrowers === 0 && entry.dead) {
    try {
      entry.db.close();
    } catch {
      // A broken connection evicts all the same.
    }
  }
}

function retireWalPathCensus(entry: WalPathCensusEntry): void {
  entry.dead = true;
  if (entry.borrowers === 0) {
    try {
      entry.db.close();
    } catch {
      // A broken connection evicts all the same.
    }
  }
}

function dropWalPathCensus(dbPath: string): void {
  const entry = walPathCensuses.get(dbPath);
  if (entry === undefined) return;
  walPathCensuses.delete(dbPath);
  retireWalPathCensus(entry);
}

export function __closeProjectedPathCensusesForTest(): void {
  for (const dbPath of [...walPathCensuses.keys()]) dropWalPathCensus(dbPath);
  projectedPathCensuses.clear();
}

/**
 * Retire a projection path's persistent WAL census connection before its file
 * is replaced. Publication must call this before removing the file's `-wal`/`-shm`
 * sidecars, or a live reader keeps holding sidecars the rename discards.
 */
export function retireProjectedPathCensus(dbPath: string): void {
  dropWalPathCensus(dbPath);
}

/** A relative path that `path.resolve` would only append: no empty, `.` or `..` segment. */
function isPlainRelativePath(relative: string): boolean {
  const bounded = `/${relative}/`;
  return path.sep === "/" && !bounded.includes("//") && !bounded.includes("/./") && !bounded.includes("/../");
}

function projectionCensusSignature(dbPath: string): { signature: string; ino: number; settled: boolean } | null {
  try {
    const stat = statSync(dbPath);
    return {
      signature: `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
      ino: stat.ino,
      settled: Date.now() - stat.mtimeMs > PROJECTED_PATH_CENSUS_SETTLE_MS,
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
 * WAL databases are memoized through `PRAGMA data_version` on a persistent
 * read-only connection instead of the file stamp: a writer publishes the `-wal`
 * sidecar before the commit is visible to stat, so no file stamp is a commit
 * token. `data_version` bumps on another connection's commit — in WAL mode
 * including commits from other processes — while an own-connection write cannot
 * bump it, which is why the memoized connection is strictly read-only. The
 * version is read before each scan, so a commit landing mid-scan re-reads on
 * the next call. A rebuild swaps in a new inode, which closes the entry.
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
  const stamp = projectionCensusSignature(dbPath);
  if (stamp === null) {
    projectedPathCensuses.delete(dbPath);
    dropWalPathCensus(dbPath);
    return null;
  }
  const walCached = walPathCensuses.get(dbPath);
  if (walCached !== undefined && walCached.ino === stamp.ino) {
    // Re-insert to keep the most recently used entry at the tail (bounded LRU).
    walPathCensuses.delete(dbPath);
    walPathCensuses.set(dbPath, walCached);
    try {
      if (walCached.db.pragma("journal_mode", { simple: true }) === "wal") {
        const dataVersion = Number(walCached.db.pragma("data_version", { simple: true }));
        if (dataVersion === walCached.dataVersion) return walCached.paths;
        walCached.borrowers++;
        try {
          walCached.paths = await scanProjectedPaths(walCached.db, memoryDir, abortSignal);
          walCached.dataVersion = dataVersion;
          return walCached.paths;
        } finally {
          releaseWalPathCensus(walCached);
        }
      }
      dropWalPathCensus(dbPath);
    } catch {
      dropWalPathCensus(dbPath);
      throwIfAborted(abortSignal, "projected path read aborted");
      return null;
    }
  } else if (walCached !== undefined) {
    // A rebuilt projection is a new inode; the old connection still holds the
    // deleted file and would never see another commit.
    dropWalPathCensus(dbPath);
  }
  const cached = projectedPathCensuses.get(dbPath);
  if (cached !== undefined && cached.signature === stamp.signature) {
    // Re-insert to keep the most recently used entry at the tail (bounded LRU).
    projectedPathCensuses.delete(dbPath);
    projectedPathCensuses.set(dbPath, cached);
    return cached.paths;
  }
  const db = openProjectionReadonly(memoryDir);
  if (!db) return null;
  let keepConnection = false;
  try {
    const wal = db.pragma("journal_mode", { simple: true }) === "wal";
    const dataVersion = wal ? Number(db.pragma("data_version", { simple: true })) : 0;
    const paths = await scanProjectedPaths(db, memoryDir, abortSignal);
    if (wal) {
      const existing = walPathCensuses.get(dbPath);
      if (existing !== undefined && existing.ino === stamp.ino) {
        // A concurrent miss already cached a connection for this inode: keep
        // it, and let the finally close the surplus local connection.
        return paths;
      }
      if (existing !== undefined) retireWalPathCensus(existing);
      walPathCensuses.set(dbPath, { ino: stamp.ino, dataVersion, db, paths, borrowers: 0 });
      keepConnection = true;
      while (walPathCensuses.size > PROJECTED_PATH_CENSUS_MAX_ENTRIES) {
        const oldest = walPathCensuses.keys().next().value;
        if (oldest === undefined) break;
        dropWalPathCensus(oldest);
      }
      return paths;
    }
    if (!stamp.settled) {
      projectedPathCensuses.delete(dbPath);
      return paths;
    }
    projectedPathCensuses.set(dbPath, { signature: stamp.signature, paths });
    while (projectedPathCensuses.size > PROJECTED_PATH_CENSUS_MAX_ENTRIES) {
      const oldest = projectedPathCensuses.keys().next().value;
      if (oldest === undefined) break;
      projectedPathCensuses.delete(oldest);
    }
    return paths;
  } catch {
    throwIfAborted(abortSignal, "projected path read aborted");
    return null;
  } finally {
    if (!keepConnection) db.close();
  }
}
