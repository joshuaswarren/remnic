import fs from "node:fs";
import path from "node:path";
import {
  type BetterSqlite3Database,
  displayErrorDetail,
  isLikelyBetterSqlite3NativeBindingError,
} from "./runtime/better-sqlite.js";

interface PoolEntry<Schema> {
  key: string;
  signature: string;
  db: BetterSqlite3Database;
  schemaVersion: unknown;
  schema: Schema;
  checkedOut: boolean;
  /** When the handle last went idle. Undefined while a lease holds it. */
  idleSince: number | undefined;
}

interface ReadLease<Schema> {
  db: BetterSqlite3Database;
  schema: Schema;
  entry: PoolEntry<Schema> | null;
}

/** What a projection open failure means, parsed at the pool's boundary before it reaches a handler. */
export interface ProjectionOpenFailure {
  memoryDir: string;
  /** Path-free class + code detail (`displayErrorDetail`), never a raw message with loader paths. */
  detail: string;
  /** true when the failure classifies as a native-binding ABI mismatch. */
  nativeBindingMismatch: boolean;
}

interface ReadPoolOptions<Schema> {
  open: (dbPath: string, memoryDir: string) => BetterSqlite3Database | null;
  readSchema: (db: BetterSqlite3Database) => Schema;
  onSetupFailure: (failure: ProjectionOpenFailure) => void;
  /** An idle handle closes after this long. 0 keeps it only until the next acquire or sweep. */
  maxIdleMs?: number;
}

const MAX_ENTRIES = 8;
/**
 * How long an idle handle may stay open. An open connection, even one with no
 * transaction, keeps a database in WAL mode for every process: a publish that
 * must leave WAL mode to change the page size fails while one exists
 * (#4197). The bound keeps that window finite when the publisher is in
 * another process, which this pool cannot drain.
 */
const DEFAULT_MAX_IDLE_MS = 10_000;
/** How often the sweeper closes handles whose idle lifetime ran out. */
const IDLE_SWEEP_INTERVAL_MS = 1_000;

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
  const maxIdleMs = options.maxIdleMs ?? DEFAULT_MAX_IDLE_MS;
  let sweeper: NodeJS.Timeout | undefined;

  /** Close handles idle for longer than `maxIdleMs`, until no idle handle is left. */
  function sweepIdleHandles(): void {
    const now = Date.now();
    for (const entry of entries.values()) {
      if (entry.checkedOut) continue;
      if (entry.idleSince !== undefined && now - entry.idleSince >= maxIdleMs) retire(entry);
    }
    // An unrefed timer never keeps a process alive; stop waking while nothing idles.
    const idleLeft = [...entries.values()].some((entry) => !entry.checkedOut);
    if (!idleLeft && sweeper) {
      clearInterval(sweeper);
      sweeper = undefined;
    }
  }

  function keepSweeperAlive(): void {
    if (sweeper) return;
    // A shorter idle lifetime than the default cadence must still be enforced.
    const sweepMs = maxIdleMs > 0 ? Math.min(IDLE_SWEEP_INTERVAL_MS, maxIdleMs) : IDLE_SWEEP_INTERVAL_MS;
    sweeper = setInterval(sweepIdleHandles, sweepMs);
    sweeper.unref();
  }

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
      // Also without the sweeper firing, an idle handle past its lifetime is retired here.
      if (pooled.idleSince !== undefined && Date.now() - pooled.idleSince >= maxIdleMs) retire(pooled);
      else {
        try {
          pooled.db.exec("BEGIN");
          const version = pooled.db.pragma("schema_version", { simple: true });
          if (version !== pooled.schemaVersion) {
            pooled.schema = options.readSchema(pooled.db);
            pooled.schemaVersion = version;
          }
          pooled.checkedOut = true;
          pooled.idleSince = undefined;
          return { db: pooled.db, schema: pooled.schema, entry: pooled };
        } catch {
          retire(pooled);
        }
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
      const entry: PoolEntry<Schema> = {
        key,
        signature,
        db,
        schemaVersion,
        schema,
        checkedOut: true,
        idleSince: undefined,
      };
      entries.set(key, entry);
      return { db, schema, entry };
    } catch (error) {
      closeProjectionReadHandle(db);
      // The boundary of the read pool: parse once here, hand the handler a domain object.
      options.onSetupFailure({
        memoryDir,
        detail: displayErrorDetail(error),
        nativeBindingMismatch: isLikelyBetterSqlite3NativeBindingError(error),
      });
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
      entry.idleSince = Date.now();
      keepSweeperAlive();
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
