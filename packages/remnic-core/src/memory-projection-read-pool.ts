import fs from "node:fs";
import path from "node:path";
import type { BetterSqlite3Database } from "./runtime/better-sqlite.js";

interface PoolEntry<Schema> {
  key: string;
  signature: string;
  db: BetterSqlite3Database;
  schemaVersion: unknown;
  schema: Schema;
  checkedOut: boolean;
}

interface ReadLease<Schema> {
  db: BetterSqlite3Database;
  schema: Schema;
  entry: PoolEntry<Schema> | null;
}

interface ReadPoolOptions<Schema> {
  open: (dbPath: string, memoryDir: string) => BetterSqlite3Database | null;
  readSchema: (db: BetterSqlite3Database) => Schema;
  onSetupFailure: (memoryDir: string, error: unknown) => void;
}

const MAX_ENTRIES = 8;

function fileSignature(dbPath: string): string | null {
  try {
    const stat = fs.statSync(dbPath);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return null;
  }
}

export function closeProjectionReadHandle(db: BetterSqlite3Database): void {
  try {
    db.close();
  } catch {
    // A cleanup failure must not mask the original read error.
  }
}

/** One idle connection per file, with a new read transaction for every lease. */
export function createProjectionReadPool<Schema>(options: ReadPoolOptions<Schema>) {
  const entries = new Map<string, PoolEntry<Schema>>();

  function retire(entry: PoolEntry<Schema>): void {
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    // A reentrant read may retire an active lease; its owner closes it on return.
    if (!entry.checkedOut) closeProjectionReadHandle(entry.db);
  }

  function makeRoom(): boolean {
    if (entries.size < MAX_ENTRIES) return true;
    for (const entry of entries.values()) {
      if (!entry.checkedOut) {
        retire(entry);
        return true;
      }
    }
    return false;
  }

  function acquire(dbPath: string, memoryDir: string): ReadLease<Schema> | null {
    const key = path.resolve(dbPath);
    const signature = fileSignature(dbPath);
    const pooled = entries.get(key);
    if (signature === null) {
      if (pooled) retire(pooled);
      return null;
    }

    if (pooled && pooled.signature !== signature) {
      retire(pooled);
    } else if (pooled && !pooled.checkedOut) {
      try {
        pooled.db.exec("BEGIN");
        const version = pooled.db.pragma("schema_version", { simple: true });
        if (version !== pooled.schemaVersion) {
          pooled.schema = options.readSchema(pooled.db);
          pooled.schemaVersion = version;
        }
        pooled.checkedOut = true;
        return { db: pooled.db, schema: pooled.schema, entry: pooled };
      } catch {
        retire(pooled);
      }
    }

    const db = options.open(dbPath, memoryDir);
    if (!db) return null;
    try {
      const schema = options.readSchema(db);
      // A nested lease cannot share its caller's read transaction.
      if (entries.has(key)) return { db, schema, entry: null };
      const schemaVersion = db.pragma("schema_version", { simple: true });
      if (!makeRoom()) return { db, schema, entry: null };
      const entry: PoolEntry<Schema> = { key, signature, db, schemaVersion, schema, checkedOut: true };
      entries.set(key, entry);
      return { db, schema, entry };
    } catch (error) {
      closeProjectionReadHandle(db);
      options.onSetupFailure(memoryDir, error);
      return null;
    }
  }

  function release({ db, entry }: ReadLease<Schema>): void {
    if (!entry || entries.get(entry.key) !== entry) {
      closeProjectionReadHandle(db);
      return;
    }
    try {
      db.exec("COMMIT");
      entry.checkedOut = false;
    } catch {
      entry.checkedOut = false;
      retire(entry);
    }
  }

  function clear(): void {
    for (const entry of entries.values()) retire(entry);
  }

  return { acquire, release, clear };
}
