/**
 * Find one active memory by id without reading the whole store.
 *
 * Every lookup by id used to call `readAllMemories()`. On a store with 150k files
 * a single update could take minutes, and the capture request that caused it waited.
 */
import { realpath } from "node:fs/promises";
import path from "node:path";
import { mapInBatches } from "../map-in-batches.js";
import { readProjectedMemoryStates } from "../memory-projection-batch.js";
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

/** Consume pending IDs in corpus order, matching the single lookup's first hit. */
export function collectFirstMemoryMatches(
  memories: Iterable<MemoryFile>,
  pending: Set<string>,
  found: Map<string, MemoryFile>,
): void {
  for (const memory of memories) {
    const id = memory.frontmatter.id;
    if (pending.delete(id)) found.set(id, memory);
    if (pending.size === 0) break;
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

/**
 * `findActiveMemoryById` for many ids: one projection read for every candidate
 * path, one usual-path probe, at most one directory walk and one corpus read —
 * whatever the id count. A traversal of N links used to run the whole chain
 * N times, and each projected lookup opened its own database connection.
 *
 * The probe order per id is unchanged (projection, usual paths, name scan,
 * full scan) and every candidate file is still checked against the id it was
 * found under. Result index matches the request index; misses are null.
 */
export async function findActiveMemoriesByIds(
  storage: MemoryByIdStorage,
  ids: readonly string[],
): Promise<(MemoryFile | null)[]> {
  const found = new Map<string, MemoryFile>();
  const pending = new Set(ids);
  const readCandidate = async (id: string, filePath: string): Promise<void> => {
    if (found.has(id)) return;
    const memory = await storage.readMemoryByPath(filePath);
    if (memory?.frontmatter.id === id) found.set(id, memory);
  };

  const states = readProjectedMemoryStates(storage.dir, pending)?.states;
  if (states !== undefined) {
    await mapInBatches([...pending], async (id) => {
      const state = states.get(id);
      if (state === undefined) return;
      const pathRel = path.normalize(state.pathRel);
      if (!ACTIVE_DIRS.has(pathRel.split(path.sep)[0]) || (await isLinkedOrMissing(storage.dir, pathRel))) return;
      await readCandidate(id, path.join(storage.dir, pathRel));
    });
    for (const id of found.keys()) pending.delete(id);
  }

  // Written since the projection was built.
  if (pending.size > 0) {
    const usualPaths = await probeUsualPaths(storage.dir, [...pending]);
    await mapInBatches([...pending], async (id) => {
      const usualPath = usualPaths.get(id);
      if (usualPath === undefined) return;
      if (!ACTIVE_DIRS.has(path.relative(storage.dir, usualPath).split(path.sep)[0])) return;
      await readCandidate(id, usualPath);
    });
    for (const id of found.keys()) pending.delete(id);
  }

  // Moved since then.
  if (pending.size > 0) {
    const existingPaths = await storage.findExistingMemoryPaths([...pending]);
    await mapInBatches([...pending], async (id) => {
      for (const filePath of existingPaths.get(id) ?? []) {
        const memory = await storage.readMemoryByPath(filePath);
        if (memory?.frontmatter.id === id) {
          found.set(id, memory);
          return;
        }
      }
    });
    for (const id of found.keys()) pending.delete(id);
  }

  // A file that is not named after its id, or no such memory.
  if (pending.size > 0) {
    collectFirstMemoryMatches(await storage.readAllMemories(), pending, found);
  }
  return ids.map((id) => found.get(id) ?? null);
}
