import type { MemoryCategory } from "./types.js";
import { openProjectionReadonly, resolveProjectedMemoryPath } from "./memory-projection-store.js";

export interface ProjectedMemoryCategoryRow {
  memoryId: string;
  path: string;
  status: string;
}

/** Shape of the three columns this module's SELECT projects. */
interface ProjectedCategoryStatusRow {
  memory_id?: string;
  path_rel?: string;
  status?: string;
}

/**
 * List projected memories of one category, optionally narrowed to `statuses`.
 * Served by the `idx_memory_current_category_status` composite index. The
 * semantic-rule verifier uses it to seed its rule-memory cache from the
 * projection (a few indexed rows) instead of `readAllMemories()` (a scan of
 * every memory file) when the in-memory rule cache is cold. Returns null when
 * the projection cannot be read so the caller can fall back to a full scan.
 */
export function readProjectedMemoryIdsByCategoryStatus(
  memoryDir: string,
  category: MemoryCategory,
  statuses?: readonly string[],
): ProjectedMemoryCategoryRow[] | null {
  const db = openProjectionReadonly(memoryDir);
  if (!db) return null;
  try {
    const statusClause =
      statuses && statuses.length > 0
        ? `AND status IN (${statuses.map(() => "?").join(", ")})`
        : "";
    const statement = db.prepare(
      `
        SELECT memory_id, path_rel, status
        FROM memory_current
        WHERE category = ? ${statusClause}
        ORDER BY memory_id
      `,
    );
    // SAFETY: the SELECT projects exactly the three columns ProjectedCategoryStatusRow declares.
    const rows = statement.all(category, ...(statuses ?? [])) as ProjectedCategoryStatusRow[];
    const out: ProjectedMemoryCategoryRow[] = [];
    for (const row of rows) {
      const { memory_id: memoryId, path_rel: pathRel, status } = row;
      if (memoryId === undefined || pathRel === undefined || status === undefined) continue;
      // path_rel is containment-checked against the memory root.
      const filePath = resolveProjectedMemoryPath(memoryDir, pathRel);
      if (!filePath) continue;
      out.push({ memoryId, path: filePath, status });
    }
    return out;
  } catch {
    return null;
  } finally {
    db.close();
  }
}
