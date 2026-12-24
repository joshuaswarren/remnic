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
 * The second rebuild may be left out only when it would read exactly what the
 * first one read. Every memory write and removal, by any process, moves the
 * version that is part of the `basis`, so the handover ends with the first change.
 */
import type { ContentHashIndex } from "./content-hash-index.js";

interface Offer {
  /** Weak, so that an offer does not keep the index of a closed store in memory. */
  index: WeakRef<ContentHashIndex>;
  basis: string;
}

const offers = new Map<string, Offer>();

/** `basis` names everything the rebuild depended on, as it was before the rebuild read the corpus. */
export function offerFactHashIndex(stateDir: string, index: ContentHashIndex, basis: string | null): void {
  if (basis === null) offers.delete(stateDir);
  else offers.set(stateDir, { index: new WeakRef(index), basis });
}

export function withdrawFactHashIndex(stateDir: string): void {
  offers.delete(stateDir);
}

/**
 * Fills `createIndex()` with the offered index, or returns null when the caller has to rebuild its own:
 * nothing is offered, something in the basis or the index file changed, or the offered index has unsaved changes.
 */
export async function takeFactHashIndex(
  stateDir: string,
  currentBasis: () => string | null,
  createIndex: () => ContentHashIndex,
): Promise<ContentHashIndex | null> {
  const offer = offers.get(stateDir);
  const offered = offer?.index.deref();
  if (!offer || !offered || !(await offered.isDiskFingerprintCurrent())) return null;
  // Only now, and with no pause until the copy is made: a write can land while the file is checked.
  if (offers.get(stateDir) !== offer || offer.basis !== currentBasis()) return null;
  const index = createIndex();
  return index.copyFrom(offered) ? index : null;
}
