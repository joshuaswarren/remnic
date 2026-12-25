import { readFile } from "node:fs/promises";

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
 * Read a SQLite database that another connection may be writing to. The result
 * is one consistent state and includes what is still in the write-ahead log, so
 * the sidecar files are not needed next to it.
 *
 * `raw` is what a plain read of the file returned. It is already complete for a
 * WAL database without a log file, because nobody has that database open; a
 * connection would only leave new sidecar files behind.
 */
export async function snapshotSqliteDatabase(dbPath: string, raw: Buffer): Promise<Buffer> {
  if (raw[READ_VERSION_OFFSET] === WAL_READ_VERSION && !(await fileExists(`${dbPath}-wal`))) return raw;
  const db = openBetterSqlite3(dbPath, { readonly: true });
  try {
    return db.serialize();
  } finally {
    db.close();
  }
}
