import type { BetterSqlite3Database } from "./runtime/better-sqlite.js";

/**
 * Composite `memory_current(category, status)` index (issue #15477). It serves
 * the semantic-rule verifier's cold-cache rule lookup — one index range scan
 * instead of a category scan plus a status filter. Kept in its own module so
 * the ratcheted projection store does not grow for a DDL statement.
 */
export const MEMORY_CURRENT_CATEGORY_STATUS_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_memory_current_category_status ON memory_current(category, status)";

/** Create the composite index on a projection database that may predate it. */
export function ensureMemoryCurrentCategoryStatusIndex(db: BetterSqlite3Database): void {
  db.exec(MEMORY_CURRENT_CATEGORY_STATUS_INDEX_SQL);
}
