import { rm, stat } from "node:fs/promises";
import { isErrnoCode } from "../utils/errno.js";
import { log } from "../logger.js";
import {
  displayErrorDetail,
  openBetterSqlite3,
  type BetterSqlite3Database,
} from "../runtime/better-sqlite.js";
import { commitPreparedFileAtomically } from "./atomic-file.js";

const SETTLE_BUSY_TIMEOUT_MS = 5000;
const PROJECTION_SIDECARS = ["-journal", "-wal", "-shm"] as const;

/**
 * Remove every journal sidecar the file being replaced could leave behind.
 * A rename moves only the main file: a surviving `-journal` or `-wal` would be
 * replayed into the NEW database on its next read-write open.
 */
async function removeProjectionSidecars(dbPath: string): Promise<void> {
  await Promise.all(
    PROJECTION_SIDECARS.map((suffix) =>
      rm(`${dbPath}${suffix}`, { force: true }).catch(() => undefined),
    ),
  );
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
 * file it belongs to; for WAL a TRUNCATE checkpoint folds the frames into the
 * main file (which also makes the backup copy of the old file complete). A
 * journal whose database is gone has no owner and is removed.
 *
 * The sidecars of a live database stay. Other processes may have it open, and
 * under WAL they share their locks through `-shm`: without it each process
 * makes a new one, and they silently overwrite each other's commits. Only the
 * swap in {@link publishPreparedProjection} may remove them.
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
        const checkpoint = (
          db.pragma("wal_checkpoint(TRUNCATE)") as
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
  return commitPreparedFileAtomically(tempPath, outputPath, backupPath, async () => {
    await beforeSwap?.();
    await settleProjectionJournal(outputPath);
    await removeProjectionSidecars(outputPath);
  });
}
