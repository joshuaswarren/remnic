import { stat } from "node:fs/promises";
import { isErrnoCode } from "../utils/errno.js";
import { log } from "../logger.js";
import {
  displayErrorDetail,
  openBetterSqlite3,
  type BetterSqlite3Database,
} from "../runtime/better-sqlite.js";

const SETTLE_BUSY_TIMEOUT_MS = 5000;

/**
 * Settle what a crashed writer left beside the live projection, before the
 * rebuild reads it.
 *
 * A writer that dies in the middle of a commit leaves a hot `-journal`, or a
 * `-wal` that nobody has recovered. The rebuild reads the old rows and copies
 * the backup over readonly connections, and those cannot repair the file. A
 * read on a read-write connection does. Side files whose database is gone need
 * nothing here: SQLite removes them when the next database is created.
 */
export async function settleProjectionJournal(dbPath: string): Promise<void> {
  try {
    await stat(dbPath);
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) throw err;
    return;
  }
  let db: BetterSqlite3Database | undefined;
  try {
    db = openBetterSqlite3(dbPath, { fileMustExist: true });
    db.pragma(`busy_timeout = ${SETTLE_BUSY_TIMEOUT_MS}`);
    db.prepare("SELECT count(*) FROM sqlite_master").get();
  } catch (err) {
    // The publish waits for a lock itself, and it empties a file that nobody can read.
    log.warn(`memory projection: could not settle the live journal before the rebuild: ${displayErrorDetail(err)}`);
  } finally {
    db?.close();
  }
}
