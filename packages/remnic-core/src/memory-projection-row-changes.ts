/**
 * Keeps the row changes that other writers make while a rebuild of the memory
 * projection runs (#4026).
 *
 * A rebuild reads every memory first and publishes at the end, so a row that
 * was updated in place in between would get its old values back. A trigger
 * notes each such update in the file itself, whichever process makes it. When
 * the publish has the write lock on the live file, it copies the noted rows
 * into the rebuilt one, before the first page moves.
 */
import { log } from "./logger.js";
import { readProjectionBuildId } from "./memory-projection-stamp.js";
import { type BetterSqlite3Database, displayErrorDetail, openBetterSqlite3 } from "./runtime/better-sqlite.js";

/**
 * The note says which part of the row changed. The rebuild may know a newer value of the other part.
 *
 * The names must differ from those of the triggers in `memory-projection-stamp.ts`:
 * `IF NOT EXISTS` would leave the second one of a name out, without an error.
 */
export const PROJECTION_ROW_CHANGES_SQL = `
  CREATE TABLE IF NOT EXISTS row_changes (seq INTEGER PRIMARY KEY, memory_id TEXT NOT NULL, part TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS memory_current_path_noted
    AFTER UPDATE OF path_rel, path_valid ON memory_current
    BEGIN INSERT INTO row_changes (memory_id, part) VALUES (new.memory_id, 'path'); END;
  CREATE TRIGGER IF NOT EXISTS memory_current_entity_noted
    AFTER UPDATE OF entity_ref ON memory_current
    BEGIN INSERT INTO row_changes (memory_id, part) VALUES (new.memory_id, 'entity'); END;
`;

/** The live projection at the moment a rebuild started, before it read any memory. */
export interface ProjectionRebuildStart {
  startedAt: string;
  /** The build that was live. Null when there was no readable one, or one from an older version. */
  liveBuildId: string | null;
  /** The last change that was noted by then. */
  lastChange: number;
}

/** A row that changed during the rebuild, with its values from the live file. */
export interface ProjectionRowChange {
  memory_id: string;
  part: "path" | "entity";
  path_rel: string;
  path_valid: number;
  entity_ref: string | null;
}

/** Call before the rebuild reads any memory. Also makes a file from an older version note its changes. */
export function noteProjectionRebuildStart(dbPath: string, startedAt: string): ProjectionRebuildStart {
  const start: ProjectionRebuildStart = { startedAt, liveBuildId: null, lastChange: 0 };
  let db: BetterSqlite3Database | undefined;
  try {
    const live = openBetterSqlite3(dbPath, { fileMustExist: true, timeout: 100 });
    db = live;
    // First, because it fails on a damaged or empty file, which must not be written to.
    live.prepare("SELECT 1 FROM memory_current LIMIT 1").get();
    start.liveBuildId = readProjectionBuildId(live);
    live.transaction(() => live.exec(PROJECTION_ROW_CHANGES_SQL))();
    start.lastChange = Number(live.prepare("SELECT coalesce(max(seq), 0) FROM row_changes").pluck().get());
  } catch (err) {
    log.debug(`memory projection: changes during this rebuild may not be noted: ${displayErrorDetail(err)}`);
  } finally {
    db?.close();
  }
  return start;
}

/** True when a rebuild that started after this one has published already. */
export function isNewerProjectionLive(live: BetterSqlite3Database, start: ProjectionRebuildStart): boolean {
  if (readProjectionBuildId(live) === start.liveBuildId) return false;
  const liveRebuiltAt = live.prepare("SELECT value FROM meta WHERE key = 'rebuiltAt'").pluck().get();
  return typeof liveRebuiltAt === "string" && liveRebuiltAt > start.startedAt;
}

/** The rows that changed in the live file since `start`. */
export function readProjectionRowChanges(
  live: BetterSqlite3Database,
  start: ProjectionRebuildStart,
): ProjectionRowChange[] {
  // An empty file, or one from an older version that could not be prepared at the start.
  const noted = live.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'row_changes'").get();
  if (noted === undefined) return [];
  // Another rebuild's file counts from one again. It also notes the rows that rebuild copied over.
  const after = readProjectionBuildId(live) === start.liveBuildId ? start.lastChange : 0;
  // SAFETY: the SELECT projects exactly the columns ProjectionRowChange declares.
  return live
    .prepare(`
      SELECT DISTINCT memory_id, part, path_rel, path_valid, entity_ref
      FROM row_changes JOIN memory_current USING (memory_id)
      WHERE seq > ?
    `)
    .all(after) as ProjectionRowChange[];
}

/** Write the changed rows into the rebuilt database. Doing it twice changes nothing. */
export function applyProjectionRowChanges(rebuilt: BetterSqlite3Database, changes: ProjectionRowChange[]): void {
  if (changes.length === 0) return;
  const setPath = rebuilt.prepare("UPDATE memory_current SET path_rel = ?, path_valid = ? WHERE memory_id = ?");
  const setEntity = rebuilt.prepare("UPDATE memory_current SET entity_ref = ? WHERE memory_id = ?");
  const setMention = rebuilt.prepare(
    "UPDATE memory_entity_mentions SET entity_ref = ? WHERE memory_id = ? AND mention_source = 'frontmatter.entityRef'",
  );
  rebuilt.transaction(() => {
    for (const change of changes) {
      if (change.part === "path") {
        setPath.run(change.path_rel, change.path_valid, change.memory_id);
        continue;
      }
      setEntity.run(change.entity_ref, change.memory_id);
      if (change.entity_ref !== null) setMention.run(change.entity_ref, change.memory_id);
    }
  })();
}
