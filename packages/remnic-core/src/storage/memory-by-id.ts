/**
 * Find one active memory by id without reading the whole store.
 *
 * Every lookup by id used to call `readAllMemories()`. On a store with 150k files
 * a single update could take minutes, and the capture request that caused it waited.
 */
import path from "node:path";
import { readProjectedMemoryState } from "../memory-projection-store.js";
import type { MemoryFile } from "../types.js";
import { RECALL_FALLBACK_DIRS } from "../utils/category-dir.js";

interface MemoryByIdStorage {
  readonly dir: string;
  readMemoryByPath(filePath: string): Promise<MemoryFile | null>;
  findExistingMemoryPaths(ids: string[]): Promise<Map<string, string[]>>;
  readAllMemories(): Promise<MemoryFile[]>;
}

/** The folders `readAllMemories()` covers. Cold and archived memories are not in them. */
const ACTIVE_DIRS = new Set(RECALL_FALLBACK_DIRS);

/** The projection and the file name are only hints: a file counts when it carries the id itself. */
export async function findActiveMemoryById(storage: MemoryByIdStorage, id: string): Promise<MemoryFile | null> {
  const projected = readProjectedMemoryState(storage.dir, id);
  if (projected && ACTIVE_DIRS.has(projected.pathRel.split(/[\\/]/)[0])) {
    const memory = await storage.readMemoryByPath(path.join(storage.dir, projected.pathRel));
    if (memory?.frontmatter.id === id) return memory;
  }
  // Written or moved since the projection was built.
  for (const filePath of (await storage.findExistingMemoryPaths([id])).get(id) ?? []) {
    const memory = await storage.readMemoryByPath(filePath);
    if (memory?.frontmatter.id === id) return memory;
  }
  // A file that is not named after its id, or no such memory.
  return (await storage.readAllMemories()).find((memory) => memory.frontmatter.id === id) ?? null;
}
