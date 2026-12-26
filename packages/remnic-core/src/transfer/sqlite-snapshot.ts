import { readFile, stat } from "node:fs/promises";

import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { fileExists } from "./fs-utils.js";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");
/** Header byte that holds the read version: 2 means the database uses a write-ahead log. */
const READ_VERSION_OFFSET = 19;
const WAL_READ_VERSION = 2;

/** Suffixes of the files that SQLite keeps beside a database while it is in use. */
export const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

export function isSqliteDatabase(raw: Buffer): boolean {
  return raw.length > READ_VERSION_OFFSET && raw.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC);
}

/**
 * Read a WAL database that nobody has open. Returns null when a log file exists
 * or the database changed during the read: the bytes can then be incomplete.
 */
async function readIdleWalDatabase(dbPath: string): Promise<Buffer | null> {
  const walPath = `${dbPath}-wal`;
  // The last connection removes the log only after its rows are in the main
  // file, so the log must be gone before the read starts, not just after it.
  if (await fileExists(walPath)) return null;
  const before = await stat(dbPath, { bigint: true });
  const content = await readFile(dbPath);
  // Look for the log first: a writer that removed it before this check has
  // changed the main file, and the comparison below then sees that.
  if (await fileExists(walPath)) return null;
  const after = await stat(dbPath, { bigint: true });
  const unchanged = before.ino === after.ino && before.size === after.size && before.mtimeNs === after.mtimeNs;
  return unchanged ? content : null;
}

/**
 * Read a SQLite database that another connection may be writing to. The result
 * is one consistent state and includes what is still in the write-ahead log, so
 * the sidecar files are not needed next to it.
 *
 * `raw` is what an earlier plain read returned. It only tells the journal mode;
 * its rows can be out of date by now. An idle WAL database is read as a file,
 * because a connection would leave new sidecar files behind.
 */
export async function snapshotSqliteDatabase(dbPath: string, raw: Buffer): Promise<Buffer> {
  if (raw[READ_VERSION_OFFSET] === WAL_READ_VERSION) {
    const idle = await readIdleWalDatabase(dbPath);
    if (idle !== null) return idle;
  }
  const db = openBetterSqlite3(dbPath, { readonly: true });
  try {
    return db.serialize();
  } finally {
    db.close();
  }
}
