/**
 * Query plans for the interactive recall FTS pre-filter.
 *
 * `searchProjection` used to open the projection once per recall per
 * namespace: file open + journal setup + `BEGIN`, a `sqlite_master` probe
 * for `recall_fts`, a full `MATCH` statement compile, and a close. A
 * multi-agent burst repeats that for every namespace of every recall, and
 * the open/compile tail lands in the interactive P95.
 *
 * The plans are few — one per namespace projection — so a small LRU holds
 * the open connection and the compiled statement. Every checkout ends the
 * read transaction, so the next `BEGIN` snapshots the newest commit; a
 * build that published in between is detected through its build id and the
 * schema probe re-runs then (a restored projection can predate the FTS
 * migration). The connection is never left inside a transaction between
 * recalls, so a held plan does not pin a WAL snapshot writers must keep.
 */
import fs from "node:fs";
import path from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { log } from "../logger.js";
import { getMemoryProjectionPath, openProjectionReadonly } from "../memory-projection-store.js";
import { readProjectionBuildId } from "../memory-projection-stamp.js";
import { createProjectedPathResolver } from "../projected-memory-path.js";
import type { RecallSearchQuery } from "../recall-tokenization.js";
import type { BetterSqlite3Database } from "../runtime/better-sqlite.js";

const FTS_MATCH_SQL = `
  SELECT m.path_rel FROM recall_fts f JOIN memory_current m ON m.rowid = f.rowid
  WHERE recall_fts MATCH ? AND m.path_valid = 1 AND m.private_record = 0 LIMIT ?
`;
const HAS_FTS_SQL = "SELECT name FROM sqlite_master WHERE type='table' AND name='recall_fts'";
type FtsBindings = [match: string, limit: number];
type FtsRow = { path_rel: string };

interface RecallFtsPlan {
  readonly dbPath: string;
  readonly ino: number | bigint;
  db: BetterSqlite3Database;
  /** Compiled for the current build; undefined when that build has no recall_fts. */
  search: BetterSqlite3.Statement<FtsBindings, FtsRow> | undefined;
  /** The build the `search` member was probed and compiled for. */
  buildId: string | null | undefined;
  /** A plan limit of zero keeps nothing: this connection closes on release. */
  transient: boolean;
}

/** Visible to tests and the bench: opens happen once per plan, not once per recall. */
export const recallFtsPlanStats = { opens: 0, reuses: 0, drops: 0 };

const RECALL_FTS_PLAN_LIMIT = 8;
let planLimit = RECALL_FTS_PLAN_LIMIT;
const plans = new Map<string, RecallFtsPlan>();

/**
 * Projection paths whose rebuild is running in the forked runner. While a
 * rebuild is in flight the daemon must not keep an idle reader: publishing a
 * page-size change needs every other connection closed to leave WAL mode,
 * and closing the plan inside the fork would only clear the fork's copy.
 * Recalls during the window use transient connections closed on release.
 */
const rebuildsInFlight = new Set<string>();

function closeConnection(db: BetterSqlite3Database): void {
  try {
    db.close();
  } catch {
    // Cleanup must not replace the original recall/open error.
  }
}

function dropPlan(dbPath: string): void {
  const plan = plans.get(dbPath);
  if (!plan) return;
  plans.delete(dbPath);
  recallFtsPlanStats.drops += 1;
  closeConnection(plan.db);
}

function evictOverflow(): void {
  while (plans.size > planLimit) {
    const oldest = plans.keys().next().value;
    if (oldest === undefined) return;
    dropPlan(oldest);
  }
}

/**
 * A checked-out plan, or null when no projection file exists. The connection
 * is left inside its read transaction; the caller ends it on release.
 */
function takePlan(dir: string): RecallFtsPlan | null {
  const dbPath = getMemoryProjectionPath(dir);
  const stat = fs.statSync(dbPath, { throwIfNoEntry: false });
  if (!stat) {
    // The projection went away since the plan was cached: the entry would
    // keep serving a deleted inode.
    dropPlan(dbPath);
    return null;
  }
  const plan = plans.get(dbPath);
  if (plan && plan.ino === stat.ino) {
    plans.delete(dbPath);
    plans.set(dbPath, plan);
    recallFtsPlanStats.reuses += 1;
    return plan;
  }
  // The file was replaced under the same path: this connection reads the old inode.
  dropPlan(dbPath);
  const db = openProjectionReadonly(dir);
  if (!db) return null;
  try {
    db.pragma("busy_timeout = 0");
  } catch (error) {
    closeConnection(db);
    throw error;
  }
  const next: RecallFtsPlan = {
    dbPath, ino: stat.ino, db, search: undefined, buildId: undefined,
    transient: planLimit === 0 || rebuildsInFlight.has(dbPath),
  };
  recallFtsPlanStats.opens += 1;
  if (next.transient) return next;
  plans.set(dbPath, next);
  evictOverflow();
  return next;
}

function releasePlan(plan: RecallFtsPlan): void {
  if (plan.transient) {
    closeConnection(plan.db);
    return;
  }
  if (!plan.db.open || !plan.db.inTransaction) return;
  try {
    plan.db.exec("COMMIT");
  } catch {
    // A transaction that cannot end cannot be trusted on the next checkout.
    dropPlan(plan.dbPath);
  }
}

/**
 * The projection supplies paths only. Null when another connection has it
 * locked — the caller waits and asks again. Every other failure is an empty
 * result, exactly the contract `searchProjection` always had.
 */
export function searchRecallFtsPaths(dir: string, query: RecallSearchQuery, maxCandidates: number): string[] | null {
  const dbPath = getMemoryProjectionPath(dir);
  let plan: RecallFtsPlan | null;
  try {
    plan = takePlan(dir);
  } catch {
    return [];
  }
  if (!plan) return [];
  try {
    // Fresh snapshot for this recall; the checkout may reuse a plan whose
    // last read ended some commits ago.
    if (!plan.db.inTransaction) plan.db.exec("BEGIN");
    const buildId = readProjectionBuildId(plan.db);
    if (buildId !== plan.buildId) {
      // Another build was published (or a restore put an older one back):
      // the FTS table check and the compile belong to a build, not to a
      // recall, so they re-run only here.
      plan.search = plan.db.prepare(HAS_FTS_SQL).get() !== undefined
        ? plan.db.prepare<FtsBindings, FtsRow>(FTS_MATCH_SQL)
        : undefined;
      plan.buildId = buildId;
    }
    const search = plan.search;
    if (search === undefined) return [];
    const quote = (text: string) => `"${text.replaceAll('"', '""')}"`;
    const groups = query.termGroups.map(group => `(${group.map(quote).join(" OR ")})`);
    // Quoted phrases go to FTS verbatim and come first; prose terms still widen the set.
    const rows = query.phrases.length
      ? search.all(query.phrases.map(quote).join(" OR "), maxCandidates)
      : [];
    if (groups.length) {
      let matches = search.all(groups.join(" AND "), maxCandidates);
      if (!matches.length && groups.length > 1) {
        matches = search.all(groups.join(" OR "), maxCandidates);
      }
      rows.push(...matches);
    }
    // One resolver for the whole page: the root and each folder resolve
    // once, not once per candidate.
    const resolver = createProjectedPathResolver(dir);
    return [...new Set(rows.map(row => row.path_rel))].slice(0, maxCandidates)
      .filter(relative => resolver(relative) !== null)
      .map(relative => path.resolve(dir, relative));
  } catch (error) {
    // SQLITE_BUSY, or SQLITE_BUSY_RECOVERY while another connection sets up the WAL.
    if (error instanceof Error && "code" in error && String(error.code).startsWith("SQLITE_BUSY")) return null;
    // A plan that fails for another reason may be broken; do not keep it.
    dropPlan(dbPath);
    log.debug(`Recall projection unavailable, using the local window: ${error}`);
    return [];
  } finally {
    releasePlan(plan);
  }
}

/** Test seam: `0` forces the open-per-recall behavior the cache replaced. */
export function __setRecallFtsPlanLimitForTest(limit: number | null): void {
  planLimit = limit ?? RECALL_FTS_PLAN_LIMIT;
  evictOverflow();
}

/**
 * Releases the cached plan for one projection file path. Publishing calls
 * this before leaving WAL mode: `journal_mode = DELETE` needs every other
 * connection to the file closed, and a cached plan keeps an idle reader
 * open between recalls.
 */
export function closeRecallFtsPlanForPath(dbPath: string): void {
  dropPlan(dbPath);
}

/**
 * Marks a projection rebuild as running for `dir`: the cached reader closes
 * now and new checkouts stay transient until `noteProjectionRebuildEnded`.
 * Called by the scheduler when it forks the rebuild runner.
 */
export function noteProjectionRebuildStarted(dir: string): void {
  const dbPath = getMemoryProjectionPath(dir);
  rebuildsInFlight.add(dbPath);
  dropPlan(dbPath);
}

export function noteProjectionRebuildEnded(dir: string): void {
  rebuildsInFlight.delete(getMemoryProjectionPath(dir));
}

/** Releases the cached connections at teardown, or before replacing one projection. */
export function closeRecallFtsPlans(dir?: string): void {
  if (dir !== undefined) {
    dropPlan(getMemoryProjectionPath(dir));
    return;
  }
  for (const dbPath of plans.keys()) dropPlan(dbPath);
}
