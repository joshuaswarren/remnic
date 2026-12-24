/**
 * Which pairs of token sets can reach a Jaccard similarity floor, without
 * comparing every set to every other one.
 *
 * Two sets at or above the floor must share most of their tokens. So each set
 * is listed under only a run of its rarest tokens, and two sets that can reach
 * the floor always meet under a token they share. A pair that is returned may
 * still fall short: the caller scores it. A pair that is not returned cannot
 * reach the floor.
 *
 * Each set has two runs. Against any set it must share `floor × size` tokens,
 * which gives the long run. Against a set at least as large it must share
 * `2 × floor / (1 + floor) × size`, which is more, so a shorter run is enough.
 * The rarest token a pair shares is in the smaller set's short run and in the
 * larger set's long run, so a pair is looked up only where those two meet. A
 * tag most sets carry then stays out of the short runs, and sets that share
 * nothing else are not paired through it.
 */

export interface JaccardCandidateIndex {
  /**
   * Positions below `index` that may reach the floor with it, ascending. Each
   * is found when the caller asks for it, so a caller that stops at its first
   * match does not pay for the rest of a long list.
   */
  before(index: number): Iterable<number>;
  /** Positions above `index` that may reach the floor with it, ascending. */
  after(index: number): number[];
}

export interface JaccardCandidateIndexOptions {
  /** Sets are only paired with sets whose value here is the same. */
  partitionOf?: (index: number) => string | undefined;
}

/**
 * The slack keeps a product that is a whole number in exact arithmetic, and a
 * hair above it in floating point, from being rounded up to the next one.
 * Rounding down only lists a set under one more token.
 */
const OVERLAP_ROUNDING_SLACK = 1e-9;

function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Sets listed under each token: by their long run, and by their short run. */
interface TokenPostings {
  long: Map<string, number[]>;
  short: Map<string, number[]>;
}

function appendPosting(postings: Map<string, number[]>, token: string, index: number): void {
  const posting = postings.get(token);
  if (posting) posting.push(index);
  else postings.set(token, [index]);
}

/**
 * A set that must share `minShared` tokens has `minShared - 1` of them after
 * the rarest one it shares. So that rarest shared token is among the set's
 * first `size - minShared + 1` tokens, rarest first.
 */
function runLength(size: number, minSharedRatio: number): number {
  const minShared = Math.max(1, Math.ceil(minSharedRatio * size - OVERLAP_ROUNDING_SLACK));
  return Math.max(0, size - minShared + 1);
}

export function buildJaccardCandidateIndex(
  sets: ReadonlyArray<ReadonlySet<string> | null | undefined>,
  minJaccard: number,
  options: JaccardCandidateIndexOptions = {},
): JaccardCandidateIndex {
  // A floor above 1 is reached by no pair, and lists none. A floor of 0 is
  // reached by every pair, which this index cannot list.
  if (!(minJaccard > 0)) {
    throw new RangeError(`minJaccard must be above 0 (got ${String(minJaccard)}); every pair reaches a floor of 0`);
  }

  const frequency = new Map<string, number>();
  for (const set of sets) {
    if (!set) continue;
    for (const token of set) {
      frequency.set(token, (frequency.get(token) ?? 0) + 1);
    }
  }

  const partitionOf = options.partitionOf;
  const minSharedWithLargerRatio = (2 * minJaccard) / (1 + minJaccard);
  const postingsByPartition = new Map<string | undefined, TokenPostings>();
  const listed: Array<{ longRun: string[]; shortRunLength: number } | null> = [];

  for (let index = 0; index < sets.length; index += 1) {
    const set = sets[index];
    if (!set || set.size === 0) {
      listed.push(null);
      continue;
    }
    const rarestFirst = [...set].sort(
      (left, right) =>
        (frequency.get(left) ?? 0) - (frequency.get(right) ?? 0) || compareCodeUnits(left, right),
    );
    const longRun = rarestFirst.slice(0, runLength(set.size, minJaccard));
    const shortRunLength = Math.min(longRun.length, runLength(set.size, minSharedWithLargerRatio));
    listed.push({ longRun, shortRunLength });

    const partition = partitionOf ? partitionOf(index) : undefined;
    let postings = postingsByPartition.get(partition);
    if (!postings) {
      postings = { long: new Map(), short: new Map() };
      postingsByPartition.set(partition, postings);
    }
    for (let at = 0; at < longRun.length; at += 1) {
      appendPosting(postings.long, longRun[at], index);
      if (at < shortRunLength) appendPosting(postings.short, longRun[at], index);
    }
  }

  /** The listings that can hold a set `index` reaches the floor with. Each is ascending. */
  const peerListings = (index: number): number[][] => {
    const entry = listed[index];
    if (!entry) return [];
    const postings = postingsByPartition.get(partitionOf ? partitionOf(index) : undefined);
    if (!postings) return [];
    const listings: number[][] = [];
    for (let run = 0; run < entry.longRun.length; run += 1) {
      // This set's short run meets the other set's long run, and its long run
      // the other's short run. A short run is the start of the long one, so a
      // token in both needs only the long listing.
      const posting = (run < entry.shortRunLength ? postings.long : postings.short).get(entry.longRun[run]);
      if (posting) listings.push(posting);
    }
    return listings;
  };

  function* before(index: number): Generator<number> {
    const listings = peerListings(index);
    const cursors = new Int32Array(listings.length);
    let last = -1;
    for (;;) {
      // The lowest position not yet returned, across the listings.
      let next = index;
      for (let listing = 0; listing < listings.length; listing += 1) {
        const posting = listings[listing];
        let at = cursors[listing];
        while (at < posting.length && posting[at] <= last) at += 1;
        cursors[listing] = at;
        if (at < posting.length && posting[at] < next) next = posting[at];
      }
      if (next >= index) return;
      last = next;
      yield next;
    }
  }

  const after = (index: number): number[] => {
    const found = new Set<number>();
    for (const posting of peerListings(index)) {
      for (let at = posting.length - 1; at >= 0 && posting[at] > index; at -= 1) {
        found.add(posting[at]);
      }
    }
    return [...found].sort((left, right) => left - right);
  };

  return { before, after };
}
