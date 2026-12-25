import { rm, stat } from "node:fs/promises";
import { isErrnoCode } from "../utils/errno.js";
import { log } from "../logger.js";
import {
  displayErrorDetail,
  openBetterSqlite3,
  type BetterSqlite3Database,
} from "../runtime/better-sqlite.js";

const SETTLE_BUSY_TIMEOUT_MS = 5000;

/**
 * Settle the live projection's rollback journal before a rebuilt file is
 * renamed over it.
 *
 * In-place projection writers use a rollback journal, so a crash mid-commit
 * leaves a hot `-journal` beside the database. A rename does not move that
 * journal, and the next read-write open would replay the old file's pages
 * into the new one. A read on a read-write connection rolls the journal back
 * into the file it belongs to and deletes it, which also makes the backup copy
 * of the old file consistent. A journal whose database is gone has no owner.
 */
export async function settleProjectionJournal(dbPath: string): Promise<void> {
  try {
    await stat(dbPath);
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) throw err;
    await rm(`${dbPath}-journal`, { force: true });
    return;
  }
  let db: BetterSqlite3Database | undefined;
  try {
    db = openBetterSqlite3(dbPath, { fileMustExist: true });
    db.pragma(`busy_timeout = ${SETTLE_BUSY_TIMEOUT_MS}`);
    db.prepare("SELECT count(*) FROM sqlite_master").get();
  } catch (err) {
    // The rebuild replaces this file either way; a locked or unreadable file must not block it.
    log.warn(`memory projection: could not settle the live journal before the swap: ${displayErrorDetail(err)}`);
  } finally {
    db?.close();
  }
}
