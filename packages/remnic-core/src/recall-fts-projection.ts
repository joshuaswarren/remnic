import fs from "node:fs";
import path from "node:path";
import type { BetterSqlite3Database } from "./runtime/better-sqlite.js";
import { openBetterSqlite3 } from "./runtime/better-sqlite.js";

export const RECALL_FTS_META_KEY = "recallFts";
export const RECALL_FTS_META_VALUE = "fts5-v1";

/** Interactive recall FTS index (issue #3843). Idempotent for rebuilds and hot opens. */
export function ensureRecallFtsProjection(db: BetterSqlite3Database): void {
  const exists = db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'shadow') AND name = 'recall_fts'",
  ).get() !== undefined;
  if (!exists) {
    db.exec("CREATE VIRTUAL TABLE recall_fts USING fts5(preview_text, tags_json, content='memory_current')");
  }
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)")
    .run(RECALL_FTS_META_KEY, RECALL_FTS_META_VALUE);
}

export function readRecallFtsProjectionMeta(memoryDir: string): boolean {
  const dbPath = path.join(memoryDir, "state", "memory-projection.sqlite");
  if (!fs.existsSync(dbPath)) return false;
  let db: BetterSqlite3Database | undefined;
  try {
    db = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(RECALL_FTS_META_KEY);
    // SAFETY: sqlite row shape matches the SELECT value projection written by ensureRecallFtsProjection.
    return (row as { value?: string } | undefined)?.value === RECALL_FTS_META_VALUE;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}
