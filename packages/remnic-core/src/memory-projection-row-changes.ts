/**
 * Keeps the row changes that other writers make while a rebuild of the memory
 * projection runs (#4026).
 *
 * A rebuild reads every memory first and replaces the live file at the end, so
 * a row that was updated in place in between would get its old values back. A
 * trigger notes each such update in the file itself, whichever process makes
 * it. Right before the swap, the rebuild copies the noted rows over.
 */
import { log } from "./logger.js";
import { type BetterSqlite3Database, displayErrorDetail, openBetterSqlite3 } from "./runtime/better-sqlite.js";

/** The note says which part of the row changed. The rebuild may know a newer value of the other part. */
export const PROJECTION_ROW_CHANGES_SQL = `
  CREATE TABLE IF NOT EXISTS row_changes (seq INTEGER PRIMARY KEY, memory_id TEXT NOT NULL, part TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS memory_current_path_changed
    AFTER UPDATE OF path_rel, path_valid ON memory_current
    BEGIN INSERT INTO row_changes (memory_id, part) VALUES (new.memory_id, 'path'); END;
  CREATE TRIGGER IF NOT EXISTS memory_current_entity_changed
    AFTER UPDATE OF entity_ref ON memory_current
    BEGIN INSERT INTO row_changes (memory_id, part) VALUES (new.memory_id, 'entity'); END;
`;

/** The live projection at the moment a rebuild started, before it read any memory. */
export interface ProjectionRebuildStart {
  startedAt: string;
  /** When the live file was built. Undefined when there was no readable one. */
  liveRebuiltAt: string | undefined;
  /** The last change that was noted by then. */
  lastChange: number;
}

interface ChangedRow {
  memory_id: string;
  part: "path" | "entity";
  path_rel: string;
  path_valid: number;
  entity_ref: string | null;
}

function hasTable(db: BetterSqlite3Database, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function rebuiltAtOf(db: BetterSqlite3Database): string | undefined {
  // SAFETY: meta.value is a TEXT NOT NULL column, and get() returns undefined when there is no row.
  return db.prepare("SELECT value FROM meta WHERE key = 'rebuiltAt'").pluck().get() as string | undefined;
}

/** Call before the rebuild reads any memory. Also makes a file from an older version note its changes. */
export function noteProjectionRebuildStart(dbPath: string, startedAt: string): ProjectionRebuildStart {
  let db: BetterSqlite3Database | undefined;
  try {
    db = openBetterSqlite3(dbPath, { fileMustExist: true, timeout: 100 });
    // First, because it fails on a damaged or empty file, which must not be written to.
    const liveRebuiltAt = rebuiltAtOf(db);
    db.exec(PROJECTION_ROW_CHANGES_SQL);
    const lastChange = Number(db.prepare("SELECT coalesce(max(seq), 0) FROM row_changes").pluck().get());
    return { startedAt, liveRebuiltAt, lastChange };
  } catch (err) {
    log.debug(`memory projection: no usable live file at the start of the rebuild: ${displayErrorDetail(err)}`);
    return { startedAt, liveRebuiltAt: undefined, lastChange: 0 };
  } finally {
    db?.close();
  }
}

/**
 * Copy the rows that changed since `start` from the live file to the rebuilt
 * one. The caller holds the exclusive lock on `live`, so no change can follow.
 * Throws when a rebuild that started later has replaced the live file.
 */
export function keepProjectionRowChanges(
  live: BetterSqlite3Database,
  rebuiltPath: string,
  start: ProjectionRebuildStart,
): void {
  const liveRebuiltAt = hasTable(live, "meta") ? rebuiltAtOf(live) : undefined;
  const replaced = liveRebuiltAt !== start.liveRebuiltAt;
  if (replaced && liveRebuiltAt !== undefined && liveRebuiltAt > start.startedAt) {
    throw new Error("a newer rebuild of the memory projection is already in place, so this one was dropped");
  }
  if (!hasTable(live, "row_changes")) return;
  // SAFETY: the SELECT projects exactly the columns ChangedRow declares.
  const changed = live
    .prepare(`
      SELECT DISTINCT memory_id, part, path_rel, path_valid, entity_ref
      FROM row_changes JOIN memory_current USING (memory_id)
      WHERE seq > ?
    `)
    // Another rebuild's file counts from one again. It also notes the rows that rebuild copied over.
    .all(replaced ? 0 : start.lastChange) as ChangedRow[];
  if (changed.length === 0) return;

  const rebuilt = openBetterSqlite3(rebuiltPath, { fileMustExist: true });
  try {
    const setPath = rebuilt.prepare("UPDATE memory_current SET path_rel = ?, path_valid = ? WHERE memory_id = ?");
    const setEntity = rebuilt.prepare("UPDATE memory_current SET entity_ref = ? WHERE memory_id = ?");
    const setMention = rebuilt.prepare(
      "UPDATE memory_entity_mentions SET entity_ref = ? WHERE memory_id = ? AND mention_source = 'frontmatter.entityRef'",
    );
    rebuilt.transaction(() => {
      for (const row of changed) {
        if (row.part === "path") {
          setPath.run(row.path_rel, row.path_valid, row.memory_id);
          continue;
        }
        setEntity.run(row.entity_ref, row.memory_id);
        if (row.entity_ref !== null) setMention.run(row.entity_ref, row.memory_id);
      }
    })();
  } finally {
    rebuilt.close();
  }
}
