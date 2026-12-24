/**
 * Hands a fact-hash index that was just rebuilt from the corpus to the next
 * storage object of the same store in this process.
 *
 * A process never trusts the index file it finds: a crash can have lost hashes,
 * so the first use rebuilds the index from every memory (#2016). A server has two
 * storage objects for its default store, though, the orchestrator's own and the
 * one the namespace router makes. Both rebuilt the index at each start, the
 * second one while the first recalls were waiting for the event loop.
 *
 * The second rebuild may be left out only when it would end with exactly what the
 * first one ended with. Every memory write and removal, by any process, moves the
 * version that is part of the `basis`. A hash can also be registered without a
 * write to a memory, and a rebuild would not find that one, so the index itself
 * must not have changed either. And a memory file that was edited by hand moves no
 * version: a rebuild sees the edit once the time limit of a corpus cache has
 * passed, so the offer ends when a rebuild would read the disk again.
 *
 * The offers are a layer of `ALL_CACHE_LAYERS`, so whatever empties the memory
 * caches of a store also ends its offer.
 */
import type { ContentHashIndex } from "./content-hash-index.js";

/** What a rebuild works from. Two rebuilds with the same input end with the same index. */
export interface RebuildInput {
  /** Names the state of the store and the settings that matter. Null when a change of the store would go unnoticed. */
  basis: string | null;
  /** Names the reads of the store that the caches serve. Null when a rebuild would have to read the disk. */
  corpusReads: string | null;
}

export interface FactHashIndexOffer {
  /** Weak, so that an offer does not keep the index of a closed store in memory. */
  index: WeakRef<ContentHashIndex>;
  input: RebuildInput;
  /** The `changeCount` of the index when its rebuild began, so a change during the rebuild counts too. */
  changeCount: number;
}

const offers = new Map<string, FactHashIndexOffer>();

export function offerFactHashIndex(baseDir: string, offer: FactHashIndexOffer): void {
  offers.set(baseDir, offer);
}

export function withdrawFactHashIndex(baseDir: string): void {
  offers.delete(baseDir);
}

export function withdrawAllFactHashIndexes(): void {
  offers.clear();
}

export function isFactHashIndexOffered(baseDir: string): boolean {
  return offers.has(baseDir);
}

/** The offer for this store, or null when there is none or another process has changed the index file since. */
export async function findFactHashIndexOffer(baseDir: string): Promise<FactHashIndexOffer | null> {
  const offer = offers.get(baseDir);
  return offer && (await offer.index.deref()?.isDiskFingerprintCurrent()) ? offer : null;
}

/**
 * Fill the new `index` with the offered one. False, and the caller has to rebuild, when a rebuild from `current`
 * could end differently. This does not pause, so a caller that puts the index to use in the same turn cannot be
 * overtaken by a write or a key change.
 */
export function fillFromOffer(
  baseDir: string,
  { index: offeredRef, input, changeCount }: FactHashIndexOffer,
  current: RebuildInput,
  index: ContentHashIndex,
): boolean {
  const offered = offeredRef.deref();
  if (!offered || offers.get(baseDir)?.index !== offeredRef || offered.changeCount !== changeCount) return false;
  if (input.basis === null || input.basis !== current.basis) return false;
  if (input.corpusReads === null || input.corpusReads !== current.corpusReads) return false;
  return index.copyFrom(offered);
}
