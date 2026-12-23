/**
 * The scans that hash every memory of the store for the fact-hash index.
 *
 * Hashing all memories in one go held the event loop for about 500 ms per
 * 20,000 memories, and recalls waited behind it (#3903). Each scan here pauses
 * between memories.
 *
 * A scan works from a list of memories that was read before it started. A
 * change another caller makes to the index in a pause is newer than that list.
 * Without a pause such a change could only land after the scan, so the scans
 * that write to the index watch for these changes and let them win.
 */
import { inferMemoryStatus } from "../memory-lifecycle-ledger-utils.js";
import { BackgroundSlice } from "../recall-priority.js";
import type { MemoryFile } from "../types.js";
import type { ContentHashIndex } from "./content-hash-index.js";

/** The hashes a stored memory is registered under: `StorageManager.corpusRegisteredHashes`. */
type RegisteredHashes = (memory: MemoryFile) => string[];

/**
 * Register the hashes of every active memory in `existing`. The caller has
 * cleared the index and holds its cross-process lock. Returns how many active
 * memories had no hash that could be recovered.
 */
export async function addCorpusHashesToIndex(
  factHashIndex: ContentHashIndex,
  existing: readonly MemoryFile[],
  registeredHashes: RegisteredHashes,
): Promise<number> {
  let legacyRecovered = 0;
  const slice = new BackgroundSlice();
  const watch = factHashIndex.watchDeltas();
  try {
    for (const memory of existing) {
      if (slice.due()) await slice.pause();
      // #1909 review round 15 (PR #2016): the content-hash dedup index is
      // SHARED across EVERY registered write category. persistExtraction calls
      // addContentHashDedup for every writeCategory it persists — fact,
      // procedure, preference, decision, commitment, correction, and any other
      // extracted category — into THIS one index. A rebuild restricted to
      // fact+procedure dropped every other category's hash on restart, so the
      // next extraction re-created identical active preference/decision/
      // commitment memories (the retired fact-hashes.txt load used to preserve
      // them). Index every active memory regardless of category so the corpus
      // rebuild covers the full registration surface. Over-inclusion is safe:
      // the dedup consumers (hasContentHashDedup in persistExtraction, the
      // explicit-capture negative pre-filter) confirm a hash hit with a
      // same-category corpus scan before dropping anything, so a surplus hash
      // only costs a scan — it can never wrongly suppress a write. Procedures
      // keep their round-13 behaviour: they carry no frontmatter contentHash
      // (writeMemory sets it only for facts), so they fall through to the
      // citation-strip reconstruction below, hashing the stored persist body
      // (title + steps) exactly as buildProcedurePersistBody registered it.
      if (inferMemoryStatus(memory.frontmatter, memory.path) !== "active") continue;
      const hashes = registeredHashes(memory);
      if (hashes.length === 0) {
        // Skip bodies whose configured citation cannot be stripped safely.
        legacyRecovered++;
        continue;
      }
      for (const hash of hashes) {
        factHashIndex.addFromCorpusScan(hash, memory.frontmatter.category === "fact", watch);
      }
    }
  } finally {
    factHashIndex.unwatchDeltas(watch);
  }
  return legacyRecovered;
}

/** Whether an active fact in `existing` is registered under `targetHash`. */
export async function corpusHasActiveFactHash(
  existing: readonly MemoryFile[],
  targetHash: string,
  registeredHashes: RegisteredHashes,
): Promise<boolean> {
  const slice = new BackgroundSlice();
  for (const memory of existing) {
    if (slice.due()) await slice.pause();
    if (memory.frontmatter.category !== "fact") continue;
    if (inferMemoryStatus(memory.frontmatter, memory.path) !== "active") continue;
    if (registeredHashes(memory).includes(targetHash)) return true;
  }
  return false;
}

/** How often a removal scans the store when a rebuild overtakes each scan. */
const FACT_HASH_REMOVAL_MAX_SCANS = 3;

export interface FactHashRemoval {
  factHashIndex: ContentHashIndex;
  /** Reads the memories of the store. Called once per scan. */
  readCorpus: () => Promise<readonly MemoryFile[]>;
  /** Resolves when a rebuild of the index that runs now has ended, with whether the index can be trusted. */
  rebuildEnded: () => Promise<boolean>;
  /** The memories whose hashes are removed. They do not count as holders. */
  removedIds: ReadonlySet<string>;
  removedHashes: ReadonlySet<string>;
  registeredHashes: RegisteredHashes;
}

/**
 * Remove `removedHashes` from the index, except those an active fact of the
 * store still holds.
 *
 * - A hash another caller registers in a pause belongs to a memory newer than
 *   the list this scan works from, so it is kept.
 * - A rebuild that starts after the list was read works from a newer list and
 *   may have registered a hash for a memory this list lacks. The scan then
 *   removes nothing and runs again after the rebuild.
 *
 * Returns false when a rebuild overtook every scan. The hashes are removed
 * then from the last list, and the caller must make the index rebuild.
 */
export async function removeFactHashesNoActiveFactHolds(removal: FactHashRemoval): Promise<boolean> {
  const { factHashIndex, removedIds, removedHashes, registeredHashes } = removal;
  for (let scan = 1; ; scan += 1) {
    const generation = factHashIndex.rebuildGeneration;
    const remainingMemories = await removal.readCorpus();
    const remainingActiveHashes = new Set<string>();
    const slice = new BackgroundSlice();
    const watch = factHashIndex.watchDeltas();
    try {
      for (const memory of remainingMemories) {
        if (slice.due()) await slice.pause();
        if (memory.frontmatter.category !== "fact") continue;
        if (removedIds.has(memory.frontmatter.id)) continue;
        if (inferMemoryStatus(memory.frontmatter, memory.path) !== "active") continue;
        for (const hash of registeredHashes(memory)) {
          remainingActiveHashes.add(hash);
        }
      }
      const overtaken = factHashIndex.rebuildGeneration !== generation;
      if (!overtaken || scan === FACT_HASH_REMOVAL_MAX_SCANS) {
        for (const hash of removedHashes) {
          if (remainingActiveHashes.has(hash)) continue;
          if (!watch.added.has(hash)) factHashIndex.removeByHash(hash);
          if (!watch.factAdded.has(hash)) factHashIndex.removeFactByHash(hash);
        }
        return !overtaken;
      }
    } finally {
      factHashIndex.unwatchDeltas(watch);
    }
    await removal.rebuildEnded();
  }
}
