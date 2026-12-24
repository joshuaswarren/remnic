/**
 * Which pairs of token sets can reach a Jaccard similarity floor, without
 * comparing every set to every other one.
 *
 * Two sets at or above the floor must share most of their tokens. So each set
 * is listed under only its few rarest tokens, and two sets that can reach the
 * floor are always listed under a token they share. A pair that is returned
 * may still fall short: the caller scores it. A pair that is not returned
 * cannot reach the floor.
 */

export interface JaccardCandidateIndex {
  /** Positions below `index` that may reach the floor with it, ascending. */
  before(index: number): number[];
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
  const postingsByPartition = new Map<string | undefined, Map<string, number[]>>();
  const listedTokens: Array<string[] | null> = [];

  for (let index = 0; index < sets.length; index += 1) {
    const set = sets[index];
    if (!set || set.size === 0) {
      listedTokens.push(null);
      continue;
    }
    const rarestFirst = [...set].sort(
      (left, right) =>
        (frequency.get(left) ?? 0) - (frequency.get(right) ?? 0) || compareCodeUnits(left, right),
    );
    const minShared = Math.max(1, Math.ceil(minJaccard * set.size - OVERLAP_ROUNDING_SLACK));
    const tokens = rarestFirst.slice(0, Math.max(0, set.size - minShared + 1));
    listedTokens.push(tokens);

    const partition = partitionOf ? partitionOf(index) : undefined;
    let postings = postingsByPartition.get(partition);
    if (!postings) {
      postings = new Map();
      postingsByPartition.set(partition, postings);
    }
    for (const token of tokens) {
      const posting = postings.get(token);
      if (posting) posting.push(index);
      else postings.set(token, [index]);
    }
  }

  const collect = (index: number, above: boolean): number[] => {
    const tokens = listedTokens[index];
    if (!tokens) return [];
    const postings = postingsByPartition.get(partitionOf ? partitionOf(index) : undefined);
    if (!postings) return [];
    const found = new Set<number>();
    for (const token of tokens) {
      const posting = postings.get(token);
      if (!posting) continue;
      if (above) {
        for (let at = posting.length - 1; at >= 0 && posting[at] > index; at -= 1) {
          found.add(posting[at]);
        }
      } else {
        for (let at = 0; at < posting.length && posting[at] < index; at += 1) {
          found.add(posting[at]);
        }
      }
    }
    return [...found].sort((left, right) => left - right);
  };

  return {
    before: (index) => collect(index, false),
    after: (index) => collect(index, true),
  };
}
