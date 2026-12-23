import { inferMemoryStatus } from "../memory-lifecycle-ledger-utils.js";
import { RecallPriority } from "../recall-priority.js";
import { TimeSlice } from "../time-slice.js";
import type { MemoryFile } from "../types.js";
import type { ContentHashIndex } from "./content-hash-index.js";

/** Short, because a request takes a few turns before it counts as a running recall. */
const SLICE_MS = 4;

/** Reads the memory again, and once more whenever a removal landed during the read. */
async function isActiveNow(
  index: ContentHashIndex,
  memory: MemoryFile,
  isStillActive: (memory: MemoryFile) => Promise<boolean>,
): Promise<boolean> {
  while (true) {
    const before = index.removals;
    if (!(await isStillActive(memory))) return false;
    if (index.removals === before) return true;
  }
}

/**
 * Add the hashes of every active memory to a cleared index. Hashing a large store takes seconds and runs
 * right after a restart, so it pauses often and stands still while a recall is being answered.
 *
 * `memories` was read before those pauses. A memory archived since then must not bring its hash back, but
 * another memory with the same content still needs it, so `isStillActive` reads such a memory again.
 *
 * Every category is indexed, not only facts: extraction registers all of them in this one index. A surplus
 * hash is safe, because a dedup hit is confirmed against the corpus before anything is dropped.
 *
 * Returns how many memories were skipped because no hash could be derived.
 */
export async function addCorpusHashes(
  index: ContentHashIndex,
  memories: readonly MemoryFile[],
  registeredHashes: (memory: MemoryFile) => readonly string[],
  isStillActive: (memory: MemoryFile) => Promise<boolean>,
): Promise<number> {
  const slice = new TimeSlice(undefined, SLICE_MS);
  const recalls = new RecallPriority();
  let skipped = 0;
  for (const memory of memories) {
    if (slice.due()) {
      await slice.pause();
      await recalls.giveWay();
    }
    if (inferMemoryStatus(memory.frontmatter, memory.path) !== "active") continue;
    const hashes = registeredHashes(memory);
    if (hashes.length === 0) skipped += 1;
    for (const hash of hashes) {
      if (index.removedDuringRebuild(hash) && !(await isActiveNow(index, memory, isStillActive))) continue;
      if (memory.frontmatter.category === "fact") index.addFactByHash(hash);
      else index.addByHash(hash);
    }
  }
  return skipped;
}
