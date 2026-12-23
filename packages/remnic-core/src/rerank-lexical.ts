/**
 * In-process recall rerank (`rerankProvider: "lexical"`): orders the candidate
 * pool by how well each snippet covers the query, blended with the order
 * retrieval gave it. No model, no network, no IO.
 *
 * Retrieval weighs words against the whole corpus. Inside one candidate pool
 * nearly every candidate shares the common query words, so the words that tell
 * the candidates apart have to decide: a term weighs its inverse document
 * frequency within the pool.
 */
import { normalizeRecallSurface, parseRecallSearchQuery } from "./recall-tokenization.js";

/** Share of the score that keeps the retrieval order. Tuned on LoCoMo conversations 1-5 only. */
const PRIOR_WEIGHT = 0.35;
/** The prior falls as OFFSET / (rank + OFFSET), so it separates the first few results most. */
const PRIOR_RANK_OFFSET = 2;
/** BM25 term-frequency saturation. */
const SATURATION = 1.2;
/** Characters read per snippet, so one huge memory cannot stall recall. */
export const LEXICAL_RERANK_SNIPPET_CHARS = 2000;

const WORD = /[\p{L}\p{N}]+/gu;

const SUFFIXES = [["ies", "y"], ["ied", "y"], ["ing", ""], ["ed", ""], ["es", ""], ["s", ""]] as const;

/** Folds plain English inflections, so "painted" meets "painting" and "races" meets "race". */
function stem(word: string): string {
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return word;
  let base = word;
  for (const [suffix, replacement] of SUFFIXES) {
    if (!word.endsWith(suffix) || word.endsWith("ss")) continue;
    // Three letters with a vowel must remain: "need" is not "ne", and "spring" is not "spr".
    const rest = word.slice(0, -suffix.length);
    if (rest.length < 3 || !/[aeiouy]/.test(rest)) continue;
    base = rest + replacement;
    break;
  }
  if (base !== word && base.length > 3 && base.at(-1) === base.at(-2) && !/[lsz]$/.test(base)) base = base.slice(0, -1);
  return base.length > 3 && base.endsWith("e") ? base.slice(0, -1) : base;
}

/** The one tokenization for query and snippet; they must agree for a term to match. */
function stems(text: string): string[] {
  return (normalizeRecallSurface(text).match(WORD) ?? []).map(stem);
}

/** Candidate ids, best first. Every candidate is returned once; with no match the order is unchanged. */
export function rerankLexical(
  query: string,
  candidates: ReadonlyArray<{ id: string; snippet: string }>,
): string[] {
  const parsed = parseRecallSearchQuery(query);
  const terms = [...new Set(stems([...parsed.tokens, ...parsed.phraseTokens].join(" ")))];
  const termIndex = new Map(terms.map((term, i) => [term, i]));
  const documentFrequency = new Uint32Array(terms.length);
  const counts = candidates.map(({ snippet }) => {
    const count = new Uint32Array(terms.length);
    for (const word of stems(snippet.slice(0, LEXICAL_RERANK_SNIPPET_CHARS))) {
      const i = termIndex.get(word);
      if (i === undefined) continue;
      if (count[i] === 0) documentFrequency[i]! += 1;
      count[i]! += 1;
    }
    return count;
  });
  const coverage = counts.map((count) =>
    count.reduce((sum, n, i) => {
      if (n === 0) return sum;
      const df = documentFrequency[i]!;
      const idf = Math.log(1 + (candidates.length - df + 0.5) / (df + 0.5));
      return sum + (idf * n * (SATURATION + 1)) / (n + SATURATION);
    }, 0),
  );
  const best = Math.max(0, ...coverage);
  if (best === 0) return candidates.map((c) => c.id);
  return candidates
    .map((c, rank) => ({
      id: c.id,
      rank,
      score:
        (PRIOR_WEIGHT * PRIOR_RANK_OFFSET) / (rank + PRIOR_RANK_OFFSET) +
        ((1 - PRIOR_WEIGHT) * coverage[rank]!) / best,
    }))
    .sort((a, b) => b.score - a.score || a.rank - b.rank)
    .map((c) => c.id);
}
