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
 * must not have changed either.
 *
 * The offers are a layer of `ALL_CACHE_LAYERS`, so whatever empties the memory
 * caches of a store also ends its offer.
 */
import type { ContentHashIndex } from "./content-hash-index.js";

/** What a rebuild started from. Taken before it reads the corpus, so a change during the rebuild counts too. */
export interface RebuildStart {
  /** Names everything in the store and its settings that the result depends on; null when a change would go unnoticed. */
  basis: string | null;
  changeCount: number;
}

interface Offer {
  /** Weak, so that an offer does not keep the index of a closed store in memory. */
  index: WeakRef<ContentHashIndex>;
  start: RebuildStart;
}

const offers = new Map<string, Offer>();

export function offerFactHashIndex(baseDir: string, index: ContentHashIndex, start: RebuildStart): void {
  offers.set(baseDir, { index: new WeakRef(index), start });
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

/**
 * Fills `createIndex()` with the offered index, or returns null when the caller has to rebuild its own:
 * nothing is offered, or the basis, the offered index or the index file changed since that rebuild began.
 */
export async function takeFactHashIndex(
  baseDir: string,
  currentBasis: () => string | null,
  createIndex: () => ContentHashIndex,
): Promise<ContentHashIndex | null> {
  const offer = offers.get(baseDir);
  const offered = offer?.index.deref();
  if (!offer || !offered || !(await offered.isDiskFingerprintCurrent())) return null;
  // Only now, and with no pause until the copy is made: a write can land while the file is checked.
  const { basis, changeCount } = offer.start;
  if (offers.get(baseDir) !== offer || offered.changeCount !== changeCount) return null;
  if (basis === null || basis !== currentBasis()) return null;
  const index = createIndex();
  return index.copyFrom(offered) ? index : null;
}
