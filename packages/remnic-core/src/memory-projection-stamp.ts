/**
 * What says which content a memory projection holds: the id of the build that
 * was published last, and a count of the path changes made in place since.
 *
 * Caches compare these instead of the file's stat. In WAL mode a commit lands
 * in the `-wal` file, and it becomes visible through shared memory, so no file
 * stamp changes with it. A row read inside the database is exact.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BetterSqlite3Database } from "./runtime/better-sqlite.js";

const BUILD_ID_KEY = "buildId";
const PATH_REVISION_KEY = "pathRevision";

/**
 * Mark a freshly built projection. Call it after the rows are in: the triggers
 * count every later change of a path, also one made by another process or by a
 * version that does not know the counter.
 */
export function stampProjectionBuild(db: BetterSqlite3Database): void {
  const put = db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)");
  put.run(BUILD_ID_KEY, randomUUID());
  put.run(PATH_REVISION_KEY, "0");
  const count = `UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = '${PATH_REVISION_KEY}'`;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memory_current_path_changed AFTER UPDATE OF path_rel ON memory_current
      WHEN OLD.path_rel IS NOT NEW.path_rel BEGIN ${count}; END;
    CREATE TRIGGER IF NOT EXISTS memory_current_path_added AFTER INSERT ON memory_current BEGIN ${count}; END;
    CREATE TRIGGER IF NOT EXISTS memory_current_path_removed AFTER DELETE ON memory_current BEGIN ${count}; END;
  `);
}

function readStamp(db: BetterSqlite3Database, key: string): string | null {
  return z.string().safeParse(db.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(key)).data ?? null;
}

/**
 * The id of the published build. Null for a projection without one: an empty
 * database, or a projection that an older version built.
 */
export function readProjectionBuildId(db: BetterSqlite3Database): string | null {
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  return hasMeta === undefined ? null : readStamp(db, BUILD_ID_KEY);
}

/** Changes whenever a path in `memory_current` can have changed. Null when the projection does not count changes. */
export function readProjectedPathStamp(db: BetterSqlite3Database): string | null {
  const buildId = readProjectionBuildId(db);
  const revision = buildId === null ? null : readStamp(db, PATH_REVISION_KEY);
  return revision === null ? null : `${buildId}:${revision}`;
}
