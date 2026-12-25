import { rm, stat } from "node:fs/promises";
import { isErrnoCode } from "../utils/errno.js";
import { log } from "../logger.js";
import {
  displayErrorDetail,
  openBetterSqlite3,
  type BetterSqlite3Database,
} from "../runtime/better-sqlite.js";
import { retireProjectedPathCensus } from "../memory-projection-batch.js";
import { commitPreparedFileAtomically } from "./atomic-file.js";

// Settlement runs on the daemon's event-loop thread, so it must never wait on
// a concurrent writer: the WAL checkpoint below is non-blocking (PASSIVE), and
// the rollback-mode read probe gets only a short bounded wait.
const SETTLE_BUSY_TIMEOUT_MS = 1000;
const PROJECTION_SIDECARS = ["-journal", "-wal", "-shm"] as const;

/**
 * Remove every journal sidecar the file being replaced could leave behind.
 * A rename moves only the main file: a surviving `-journal` or `-wal` would be
 * replayed into the NEW database on its next read-write open. At publish time
 * removal is authoritative (`mustRemove`): a best-effort failure would install
 * the new file beside a stale sidecar that replays into it, so the swap is
 * refused instead.
 */
async function removeProjectionSidecars(dbPath: string, mustRemove = false): Promise<void> {
  const failed = (
    await Promise.all(
      PROJECTION_SIDECARS.map(async (suffix) => {
        try {
          await rm(`${dbPath}${suffix}`, { force: true });
          return null;
        } catch (err) {
          return `${dbPath}${suffix}: ${displayErrorDetail(err)}`;
        }
      }),
    )
  ).filter((miss): miss is string => miss !== null);
  if (mustRemove && failed.length > 0) {
    throw new Error(
      `memory projection: could not remove stale journal sidecars before the swap ` +
        `(${failed.join("; ")}); refusing to publish beside a sidecar that would replay`,
    );
  }
}

/**
 * Settle the live projection's journal before a rebuilt file is renamed over
 * it.
 *
 * In-place projection writers may leave a hot journal on a crash mid-commit:
 * a `-journal` under rollback mode, or committed-but-uncheckpointed frames in
 * a `-wal` under WAL mode. A rename does not move either sidecar, and the next
 * read-write open would replay the old file's pages into the new one. For a
 * rollback journal a read on a read-write connection rolls it back into the
 * file it belongs to; for WAL a checkpoint folds the frames into the main file
 * (which also makes the backup copy of the old file complete).
 *
 * Settlement is non-destructive: it never unlinks the sidecars of a file that
 * still exists, because live connections keep using them and a new reader of
 * that file breaks on their removal. Removing sidecars is a publication-only
 * step in `publishPreparedProjection`, immediately before the rename — a
 * surviving `-wal` would replay into the swapped-in file. A journal whose
 * database is gone has no owner, so orphaned sidecars are removed here.
 */
export async function settleProjectionJournal(dbPath: string): Promise<void> {
  try {
    await stat(dbPath);
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) throw err;
    await removeProjectionSidecars(dbPath);
    return;
  }
  try {
    let db: BetterSqlite3Database | undefined;
    try {
      db = openBetterSqlite3(dbPath, { fileMustExist: true });
      db.pragma(`busy_timeout = ${SETTLE_BUSY_TIMEOUT_MS}`);
      if (db.pragma("journal_mode", { simple: true }) === "wal") {
        // SAFETY: wal_checkpoint always returns one row of three integers
        // (busy, log, checkpointed); better-sqlite3 types pragma() loosely.
        const checkpoint = (
          db.pragma("wal_checkpoint(PASSIVE)") as
            | { busy: number; log: number; checkpointed: number }[]
            | undefined
        )?.at(0);
        if (!checkpoint || checkpoint.busy !== 0 || checkpoint.log !== checkpoint.checkpointed) {
          // The swap still proceeds: a stale -wal must never be replayed into
          // the new file, so the sidecars are removed regardless. The backup
          // of the old file may just miss its last committed frames.
          log.warn(
            "memory projection: the live store was busy during the pre-swap checkpoint; " +
              "the backup copy may miss its most recent committed frames",
          );
        }
      } else {
        db.prepare("SELECT count(*) FROM sqlite_master").get();
      }
    } finally {
      db?.close();
    }
  } catch (err) {
    // The rebuild replaces this file either way; a locked or unreadable file must not block it.
    log.warn(`memory projection: could not settle the live journal before the swap: ${displayErrorDetail(err)}`);
  }
}

/**
 * Publish a rebuilt projection: settle the live file's journal one final time
 * (sidecars grown since the earlier settle must not survive the rename) and
 * install the staged file atomically.
 */
export async function publishPreparedProjection(
  tempPath: string,
  outputPath: string,
  backupPath: string | undefined,
  beforeSwap?: () => void | Promise<void>,
): Promise<string | undefined> {
  // Settle before the commit copies the live file as its backup, or a commit
  // still sitting in `-wal` would be missing from the backup copy.
  await settleProjectionJournal(outputPath);
  return commitPreparedFileAtomically(tempPath, outputPath, backupPath, async () => {
    await beforeSwap?.();
    // Settle again: frames committed since the backup copy was taken must not
    // leave a `-wal` behind that the rename discards.
    await settleProjectionJournal(outputPath);
    // Re-check after settling: an abort landing during settlement must not
    // publish.
    await beforeSwap?.();
    // Retire the path's WAL census connection first: a live reader would
    // otherwise keep holding the sidecars the rename discards.
    retireProjectedPathCensus(outputPath);
    await removeProjectionSidecars(outputPath, true);
    // Final check immediately before the rename: an abort landing during the
    // retire/removal awaits must not publish either. This can leave the live
    // file stripped of sidecars an abort would have protected, but the swap
    // is the very next await and the file was just checkpointed — the
    // no-publication-after-abort contract outranks that tail window.
    await beforeSwap?.();
  });
}
