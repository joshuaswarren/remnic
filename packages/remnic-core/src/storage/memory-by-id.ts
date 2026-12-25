/**
 * Find one active memory by id without reading the whole store.
 *
 * Every lookup by id used to call `readAllMemories()`. On a store with 150k files
 * a single update could take minutes, and the capture request that caused it waited.
 */
import { realpath } from "node:fs/promises";
import path from "node:path";
import { readProjectedMemoryState } from "../memory-projection-store.js";
import type { MemoryFile } from "../types.js";
import { RECALL_FALLBACK_DIRS } from "../utils/category-dir.js";
import { probeUsualPaths } from "./usual-memory-path.js";

interface MemoryByIdStorage {
  readonly dir: string;
  readMemoryByPath(filePath: string): Promise<MemoryFile | null>;
  findExistingMemoryPaths(ids: string[]): Promise<Map<string, string[]>>;
  readAllMemories(): Promise<MemoryFile[]>;
}

/** The folders `readAllMemories()` covers. Cold and archived memories are not in them. */
const ACTIVE_DIRS = new Set(RECALL_FALLBACK_DIRS);

/** The full read never follows links, so a link into `cold/` or `archive/` must not count as active. */
async function isLinkedOrMissing(dir: string, pathRel: string): Promise<boolean> {
  try {
    const [root, file] = await Promise.all([realpath(dir), realpath(path.join(dir, pathRel))]);
    return file !== path.join(root, pathRel);
  } catch {
    return true;
  }
}

/** The projection and the file name are only hints: a file counts when it carries the id itself. */
export async function findActiveMemoryById(storage: MemoryByIdStorage, id: string): Promise<MemoryFile | null> {
  const projected = readProjectedMemoryState(storage.dir, id);
  const pathRel = projected ? path.normalize(projected.pathRel) : "";
  if (ACTIVE_DIRS.has(pathRel.split(path.sep)[0]) && !(await isLinkedOrMissing(storage.dir, pathRel))) {
    const memory = await storage.readMemoryByPath(path.join(storage.dir, pathRel));
    if (memory?.frontmatter.id === id) return memory;
  }
  // Written since the projection was built.
  const usualPath = (await probeUsualPaths(storage.dir, [id])).get(id);
  if (usualPath !== undefined && ACTIVE_DIRS.has(path.relative(storage.dir, usualPath).split(path.sep)[0])) {
    const memory = await storage.readMemoryByPath(usualPath);
    if (memory?.frontmatter.id === id) return memory;
  }
  // Moved since then.
  for (const filePath of (await storage.findExistingMemoryPaths([id])).get(id) ?? []) {
    const memory = await storage.readMemoryByPath(filePath);
    if (memory?.frontmatter.id === id) return memory;
  }
  // A file that is not named after its id, or no such memory.
  return (await storage.readAllMemories()).find((memory) => memory.frontmatter.id === id) ?? null;
}
