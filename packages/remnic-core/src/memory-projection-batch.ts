import { statSync } from "node:fs";
import path from "node:path";
import type { MemoryProjectionCurrentState } from "./types.js";
import { isRecord } from "./store-contract.js";
import {
  getMemoryProjectionPath,
  memoryCurrentSelectExpressions,
  openProjectionReadonly,
  parseCurrentRow,
} from "./memory-projection-store.js";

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
        WHERE memory_id = ?
      `,
    );
    const states = new Map<string, MemoryProjectionCurrentState>();
    for (const memoryId of memoryIds) {
      const state = parseCurrentRow(memoryDir, select.get(memoryId) as Record<string, unknown> | undefined);
      if (state) states.set(memoryId, state);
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

/** Bounded in-process memo for the projected path census (see readProjectedMemoryPaths). */
const PROJECTED_PATH_CENSUS_MAX_ENTRIES = 8;
type ProjectedPathCensusEntry = { signature: string; paths: Set<string> };
const projectedPathCensuses = new Map<string, ProjectedPathCensusEntry>();

// Filesystem clocks can round mtime: two same-size commits inside one tick share
// a stamp. Only memoize a census taken from a stamp older than the coarsest tick
// we expect to observe; a recently-written database re-reads until it settles.
const PROJECTED_PATH_CENSUS_SETTLE_MS = 2_000;

function projectionCensusSignature(dbPath: string): { signature: string; settled: boolean } | null {
  try {
    const stat = statSync(dbPath);
    return {
      signature: `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
      settled: Date.now() - stat.mtimeMs > PROJECTED_PATH_CENSUS_SETTLE_MS,
    };
  } catch {
    return null;
  }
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
 * WAL databases are never memoized: a writer publishes the `-wal`/`-shm` sidecar stats
 * before the commit is visible through the WAL-index, so no file stamp is a commit
 * token and a cached census could be stale. They re-read on every call instead.
 *
 * The returned set is shared memo state: callers must only read it.
 */
export function readProjectedMemoryPaths(memoryDir: string): Set<string> | null {
  const dbPath = path.resolve(getMemoryProjectionPath(memoryDir));
  const stamp = projectionCensusSignature(dbPath);
  if (stamp === null) {
    projectedPathCensuses.delete(dbPath);
    return null;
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
  try {
    const paths = new Set<string>();
    for (const row of db.prepare("SELECT path_rel FROM memory_current").iterate()) {
      const relative = isRecord(row) ? row.path_rel : undefined;
      if (typeof relative === "string") paths.add(path.resolve(memoryDir, relative));
    }
    if (db.pragma("journal_mode", { simple: true }) === "wal") {
      projectedPathCensuses.delete(dbPath);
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
    return null;
  } finally {
    db.close();
  }
}
