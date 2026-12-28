/**
 * Updates of one memory's row in the memory projection, made after the storage
 * layer moved, archived or invalidated the memory's file.
 *
 * The files are the source of truth, so the caller never waits for the
 * projection. An update that finds the database locked by another process
 * waits at most `PROJECTION_ROW_UPDATE_BUSY_TIMEOUT_MS`. It is then queued and
 * tried again from a timer, together with every update that arrives for the
 * same database meanwhile. It used to wait 5 s inside one event-loop turn and
 * was then dropped without a trace (#4018).
 */
import type BetterSqlite3 from "better-sqlite3";
import { log } from "./logger.js";
import { type BetterSqlite3Database, openBetterSqlite3 } from "./runtime/better-sqlite.js";

/** The longest one try may hold the event loop while the database is locked. */
export const PROJECTION_ROW_UPDATE_BUSY_TIMEOUT_MS = 20;
/** The waits before the later tries. Together about 4.8 s, close to the 5 s the update used to wait. */
const PROJECTION_ROW_UPDATE_RETRY_DELAYS_MS: readonly number[] = [50, 100, 200, 400, 800, 1600, 1600];

export interface ProjectionRowUpdate {
  sql: string;
  /** Called on every try, so a value that depends on the files is current when the update lands. */
  params: () => unknown[];
}

/**
 * `deferred`: updates that were queued because the database was locked.
 * `lockedTries`: tries that found it locked, each at most one busy timeout long.
 * `dropped`: updates given up because it stayed locked through every try.
 */
export const projectionRowUpdateStats = { deferred: 0, lockedTries: 0, dropped: 0, preparedStatements: 0 };

interface WaitingUpdates {
  /** The latest update of each row, by memory id. */
  byMemoryId: Map<string, ProjectionRowUpdate>;
  tries: number;
}

let retryDelaysMs = PROJECTION_ROW_UPDATE_RETRY_DELAYS_MS;
/** The updates that wait for each locked database, by database path. */
const waiting = new Map<string, WaitingUpdates>();

/** The better-sqlite3 error codes after which a later try can succeed. For all but the last, another connection holds a lock. */
const RETRY_CODES: ReadonlySet<unknown> = new Set([
  "SQLITE_BUSY",
  "SQLITE_BUSY_RECOVERY",
  "SQLITE_BUSY_SNAPSHOT",
  "SQLITE_BUSY_TIMEOUT",
  // A rebuild replaced the file after this connection opened it. The next try opens the new one.
  "SQLITE_READONLY_DBMOVED",
]);

/** False when the database was locked for the whole wait. Every other failure counts as done. */
function tryUpdates(dbPath: string, updates: Iterable<ProjectionRowUpdate>): boolean {
  let db: BetterSqlite3Database | null = null;
  try {
    const opened = openBetterSqlite3(dbPath, { fileMustExist: true, timeout: PROJECTION_ROW_UPDATE_BUSY_TIMEOUT_MS });
    db = opened;
    // One prepared statement per SQL text for the whole batch: `prepare` is a
    // full SQL compile, and a deferred queue replays many updates of a few
    // shapes in this one transaction.
    // `ReturnType<typeof prepare>` resolves to the single-argument Statement<[BindParameters]>
    // branch; the statements here take positional binds, so they are `Statement<unknown[]>`.
    const statements = new Map<string, BetterSqlite3.Statement<unknown[]>>();
    opened
      .transaction(() => {
        for (const update of updates) {
          try {
            let statement = statements.get(update.sql);
            if (statement === undefined) {
              statement = opened.prepare(update.sql);
              statements.set(update.sql, statement);
              projectionRowUpdateStats.preparedStatements += 1;
            }
            statement.run(...update.params());
          } catch (error) {
            // One row that cannot be updated must not undo the others. The write
            // lock is held by now, so only a replaced file is a reason to try again.
            if (error instanceof Error && "code" in error && RETRY_CODES.has(error.code)) throw error;
          }
        }
      })
      .immediate();
    return true;
  } catch (error) {
    // Projection updates must never block the canonical filesystem mutation.
    if (!(error instanceof Error && "code" in error && RETRY_CODES.has(error.code))) return true;
    projectionRowUpdateStats.lockedTries += 1;
    return false;
  } finally {
    db?.close();
  }
}

function tryLater(dbPath: string, queue: WaitingUpdates): void {
  if (queue.tries > retryDelaysMs.length) {
    waiting.delete(dbPath);
    projectionRowUpdateStats.dropped += queue.byMemoryId.size;
    log.warn(
      `memory projection: dropped ${queue.byMemoryId.size} row update(s), the database stayed locked for ` +
        `${queue.tries} tries; the next rebuild corrects the rows`,
    );
    return;
  }
  // Not unref'd: a short-lived command stays up until the updates have landed or were given up.
  setTimeout(() => {
    // The try is synchronous, so the queue holds every update that arrived before it.
    if (tryUpdates(dbPath, queue.byMemoryId.values())) {
      waiting.delete(dbPath);
      return;
    }
    queue.tries += 1;
    tryLater(dbPath, queue);
  }, retryDelaysMs[queue.tries - 1]);
}

/**
 * Apply `update` to the row of `memoryId`. When the database is locked, or
 * other updates already wait for it, the update is queued and the call returns.
 * A later update of the same row replaces one that still waits, and the queue
 * is applied in one transaction, so a row never ends on an older state.
 */
export function applyProjectionRowUpdate(dbPath: string, memoryId: string, update: ProjectionRowUpdate): void {
  const queue = waiting.get(dbPath);
  if (queue) {
    queue.byMemoryId.set(memoryId, update);
    projectionRowUpdateStats.deferred += 1;
    return;
  }
  if (tryUpdates(dbPath, [update])) return;
  projectionRowUpdateStats.deferred += 1;
  const started: WaitingUpdates = { byMemoryId: new Map([[memoryId, update]]), tries: 1 };
  waiting.set(dbPath, started);
  tryLater(dbPath, started);
}

/** How many row updates wait for a locked database now. */
export function waitingProjectionRowUpdates(): number {
  let count = 0;
  for (const queue of waiting.values()) count += queue.byMemoryId.size;
  return count;
}

/** Resolves when no update waits for a locked database any more. */
export async function whenProjectionRowUpdatesSettled(): Promise<void> {
  while (waiting.size > 0) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 5);
    await promise;
  }
}

/** Test seam: shorter waits between tries. `null` restores the defaults. */
export function __setProjectionRowUpdateRetryDelaysForTest(delays: readonly number[] | null): void {
  retryDelaysMs = delays ?? PROJECTION_ROW_UPDATE_RETRY_DELAYS_MS;
}
