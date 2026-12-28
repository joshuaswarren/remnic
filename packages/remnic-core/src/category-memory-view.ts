/**
 * Read one category's memories without reading the whole corpus.
 *
 * Recall sections that need every rule or every procedure used to call
 * `readAllMemories()`, or to read the files one after another. On a store with
 * 150k files that took from seconds to over a minute, and the recall waited.
 */
import path from "node:path";
import { readProjectedMemoryIdsByCategoryStatus } from "./memory-projection-category-status.js";
import { type DirScannedCategory, type RuleMemoryFastStorage, readCategoryMemoriesFast } from "./rule-memories-fast.js";
import type { MemoryFile } from "./types.js";
import { type UnchangedReadStorage, readMemoryUnlessUnchanged } from "./unchanged-memory-reads.js";

const READ_CONCURRENCY = 32;

/** Read the `paths` that changed, with bounded parallelism. The result lines up with `paths`; an unreadable file is null. */
export async function readMemoriesByPath(
  storage: UnchangedReadStorage,
  paths: readonly string[],
): Promise<Array<MemoryFile | null>> {
  const loaded: Array<MemoryFile | null> = [];
  for (let start = 0; start < paths.length; start += READ_CONCURRENCY) {
    const batch = paths.slice(start, start + READ_CONCURRENCY);
    loaded.push(...(await Promise.all(batch.map((filePath) => readMemoryUnlessUnchanged(storage, filePath)))));
  }
  return loaded;
}

/**
 * Memories of one category, keyed by id. Files come from the category's own
 * directory, which includes memories written since the projection was built, and
 * from the projection's (category, status) index, which knows files kept
 * elsewhere. A file that both know is read once.
 *
 * Returns null when the projection cannot be read, so the caller can fall back
 * to a full scan. The projection can lag, so callers must check category and
 * status on the memories themselves.
 */
export async function readCategoryMemories(
  storage: RuleMemoryFastStorage,
  category: DirScannedCategory,
  statuses?: readonly string[],
): Promise<Map<string, MemoryFile> | null> {
  const projected = readProjectedMemoryIdsByCategoryStatus(storage.dir, category, statuses);
  if (projected === null) return null;
  const scanned = await readCategoryMemoriesFast(storage, category);
  const scannedPaths = new Set(scanned.map((memory) => path.resolve(memory.path)));
  const elsewhere = projected.map((row) => row.path).filter((filePath) => !scannedPaths.has(path.resolve(filePath)));

  const byId = new Map<string, MemoryFile>();
  for (const memory of await readMemoriesByPath(storage, elsewhere)) {
    if (memory) byId.set(memory.frontmatter.id, memory);
  }
  // The directory scan is newer than the projection, so it wins for an id both know.
  for (const memory of scanned) byId.set(memory.frontmatter.id, memory);
  return byId;
}
