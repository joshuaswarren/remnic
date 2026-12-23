import { copyFileSync, linkSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isErrnoCode } from "../utils/errno.js";
import { log } from "../logger.js";
import {
  displayErrorDetail,
  openBetterSqlite3,
  type BetterSqlite3Database,
} from "../runtime/better-sqlite.js";
import { keepProjectionRowChanges, type ProjectionRebuildStart } from "../memory-projection-row-changes.js";
import { syncDirectory } from "./atomic-file.js";

// Settlement runs on the daemon's event-loop thread, so it must never wait on
// a concurrent writer: the WAL checkpoint below is non-blocking (PASSIVE), and
// the rollback-mode read probe gets only a short bounded wait.
const SETTLE_BUSY_TIMEOUT_MS = 1000;
const PROJECTION_SIDECARS = ["-journal", "-wal", "-shm"] as const;
/** How long a swap waits, without blocking, for every other connection to close. */
const SWAP_WAIT_MS = 30_000;
const SWAP_POLL_MS = 10;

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
          // Not fatal: the frames stay in the -wal, and the swap folds them in.
          log.debug("memory projection: the live store was busy, so its -wal was not fully checkpointed");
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
 * Try to become the only user of the live projection. Synchronous, and never
 * waits for a lock.
 *
 * Every open WAL connection holds a shared lock, so leaving WAL succeeds only
 * when no other connection exists in any process. It folds the `-wal` into the
 * main file and deletes the side files. The exclusive transaction then keeps
 * everyone else out until the returned connection is closed.
 */
function takeOverLiveProjection(dbPath: string): BetterSqlite3Database | "busy" | "unreadable" {
  let db: BetterSqlite3Database | undefined;
  try {
    db = openBetterSqlite3(dbPath, { fileMustExist: true, timeout: 0 });
    db.pragma("locking_mode = EXCLUSIVE");
    if (db.pragma("journal_mode = DELETE", { simple: true }) === "delete") {
      db.exec("BEGIN EXCLUSIVE");
      return db;
    }
    db.close();
    return "busy";
  } catch (err) {
    db?.close();
    if (err instanceof Error && "code" in err && String(err.code).startsWith("SQLITE_BUSY")) return "busy";
    log.warn(`memory projection: could not open the live file before the swap: ${displayErrorDetail(err)}`);
    return "unreadable";
  }
}

/** Undo the mode change of {@link takeOverLiveProjection}. Without it, reads wait for writers until the next rebuild. */
function returnToWal(dbPath: string): void {
  let db: BetterSqlite3Database | undefined;
  try {
    db = openBetterSqlite3(dbPath, { fileMustExist: true, timeout: 0 });
    db.pragma("journal_mode = WAL");
  } catch (err) {
    log.warn(`memory projection: the live file stays out of WAL mode until the next rebuild: ${displayErrorDetail(err)}`);
  } finally {
    db?.close();
  }
}

/** Keep the replaced file under a second name. Opening it to copy would drop this process's SQLite locks. */
function keepAsBackup(outputPath: string, backupPath: string): void {
  mkdirSync(path.dirname(backupPath), { recursive: true });
  rmSync(backupPath, { force: true });
  try {
    linkSync(outputPath, backupPath);
  } catch (err) {
    log.debug(`memory projection: copying the backup, a hard link failed: ${displayErrorDetail(err)}`);
    copyFileSync(outputPath, backupPath);
  }
}

/**
 * Put a rebuilt projection in place of the live one.
 *
 * Between deleting a `-wal` and the rename, another connection could open the
 * old file and start a new `-wal`. SQLite would then replay the old pages into
 * the rebuilt file. A connection held across the rename would go on writing to
 * the replaced file, and its commits would vanish. So the swap waits until it
 * is the only user, and then does the backup, the rename and the release in one
 * synchronous step. If another connection stays open, it gives up and leaves
 * the live file as it is; the caller retries later.
 *
 * With `start`, rows that changed in the live file since the rebuild began are
 * copied over first, and the result of a newer rebuild is not replaced.
 */
export async function publishPreparedProjection(
  tempPath: string,
  outputPath: string,
  backupPath: string | undefined,
  beforeSwap?: () => void | Promise<void>,
  start?: ProjectionRebuildStart,
): Promise<string | undefined> {
  const giveUpAt = Date.now() + SWAP_WAIT_MS;
  let keptBackupPath: string | undefined;
  try {
    for (;;) {
      await beforeSwap?.();
      const exists = await stat(outputPath).then(
        () => true,
        (err) => {
          if (isErrnoCode(err, "ENOENT")) return false;
          throw err;
        },
      );
      const live = exists ? takeOverLiveProjection(outputPath) : undefined;
      if (live === "busy") {
        if (Date.now() >= giveUpAt) {
          throw new Error("the live memory projection stayed in use, so the rebuilt one was not put in place");
        }
        await sleep(SWAP_POLL_MS);
        continue;
      }
      const liveDb = live === "unreadable" ? undefined : live;
      let swapped = false;
      try {
        if (liveDb && start) keepProjectionRowChanges(liveDb, tempPath, start);
        if (exists && backupPath) {
          keepAsBackup(outputPath, backupPath);
          keptBackupPath = backupPath;
        }
        // With a live connection these are gone already. An unreadable or missing file can leave some.
        for (const suffix of PROJECTION_SIDECARS) rmSync(`${outputPath}${suffix}`, { force: true });
        renameSync(tempPath, outputPath);
        swapped = true;
      } finally {
        liveDb?.close();
        if (!swapped) {
          // The live file stays in use: no second name may share its pages, and it needs WAL again.
          if (keptBackupPath) rmSync(keptBackupPath, { force: true });
          if (liveDb) returnToWal(outputPath);
        }
      }
      break;
    }
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
  await syncDirectory(path.dirname(outputPath));
  return keptBackupPath;
}
