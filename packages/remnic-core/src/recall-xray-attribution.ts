/**
 * Counterfactual logprob-drop attribution for Recall X-ray (issue #15827,
 * Workbook #231 — clean-room implementation of the onebadmemory idea).
 *
 * Which recalled memory chunks actually move an answer?  The counterfactual
 * measures it directly: score the answer's support under the full recalled
 * context, then remove one chunk at a time and re-score.  A chunk's
 * attribution is the drop in support its removal causes — the leave-one-out
 * marginal contribution, so correlated chunks split credit honestly instead
 * of each claiming the whole lift.
 *
 * This file is pure: no IO, no orchestrator state, no network.  Callers
 * supply the chunk texts they already fetched; a model-backed scorer can be
 * injected later without touching the accounting (the default
 * {@link lexicalLogprobScorer} is a deterministic unigram log-likelihood
 * proxy, documented as a proxy — not a real LM logprob).
 *
 * The whole diagnostic is opt-in (`attribution` on `remnic.recall_xray`) so
 * the hot recall path pays nothing.
 */

/**
 * What the scorer grades. `memories` is the recalled context as plain chunk
 * text; the scorer returns a support score where higher means the context
 * better supports the target (the answer when supplied, else the query).
 */
export interface RecallAttributionScorerInput {
  query: string;
  /** Candidate answer whose support is measured; absent → score the query. */
  answer?: string;
  memories: string[];
}

/** Sync or async support scorer. Must be deterministic for replay. */
export type RecallAttributionScorer = (
  input: RecallAttributionScorerInput,
) => number | Promise<number>;

/** One scored memory in a counterfactual run. */
export interface RecallAttributionChunk {
  /** Stable label for the chunk (memory id or path); carried through, not read. */
  id: string;
  text: string;
}

/** Per-chunk counterfactual outcome. `index` matches the input order. */
export interface RecallChunkAttribution {
  index: number;
  /** baseline − score(context minus this chunk). Positive = the chunk helped. */
  drop: number;
  /** Fraction of total positive drop owned by this chunk; null when Σdrops ≤ 0. */
  share: number | null;
}

export interface RecallCounterfactualResult {
  /** Support score with every chunk present. */
  baseline: number;
  chunks: RecallChunkAttribution[];
}

const WORD_RE = /[\p{L}\p{N}']+/gu;

/**
 * Log-saturating unigram support proxy — the deterministic default scorer.
 * Each target token scores `log1p(count)` against the memory context:
 * a token the context supplies once scores `log 2`, repeated evidence
 * adds diminishing support, and tokens the context cannot supply score 0.
 * The sum is therefore a support (relevance) score, monotone in how well
 * the context carries the target's signal words, and — the property the
 * counterfactual needs — *dilution-free*: a chunk that carries none of
 * the target's tokens never changes the score, so removing one is a true
 * no-op instead of an apparent improvement.
 *
 * This is a proxy for an LM logprob, not the real thing: it captures which
 * chunks carry the target's signal words but ignores syntax and semantics.
 * Inject a model scorer via {@link RecallAttributionScorer} for a real
 * logprob pass — the leave-one-out accounting is unchanged.
 */
export function lexicalLogprobScorer(
  input: RecallAttributionScorerInput,
): number {
  const target = input.answer ?? input.query;
  const targetTokens = tokenize(target);
  if (targetTokens.length === 0) return 0;

  const counts = new Map<string, number>();
  for (const text of input.memories) {
    for (const token of tokenize(text)) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  let score = 0;
  for (const token of targetTokens) {
    score += Math.log1p(counts.get(token) ?? 0);
  }
  return score;
}

/**
 * Leave-one-out attribution: score the full context, then re-score once per
 * chunk with that chunk removed.  `drop_i = baseline − score_without_i`;
 * `share` normalizes over positive drops only so a harmful chunk (negative
 * drop) reports its raw drop but owns no share.  Runs the scorer n+1 times —
 * callers must keep this off latency-critical paths.
 */
export async function computeCounterfactualAttribution(
  chunks: RecallAttributionChunk[],
  target: { query: string; answer?: string },
  scorer: RecallAttributionScorer = lexicalLogprobScorer,
): Promise<RecallCounterfactualResult> {
  const memories = chunks.map((c) => c.text);
  const baseline = await scorer({ query: target.query, answer: target.answer, memories });
  const attributions: RecallChunkAttribution[] = await Promise.all(
    chunks.map(async (_, index) => {
      const without = memories.filter((_, i) => i !== index);
      const score = await scorer({ query: target.query, answer: target.answer, memories: without });
      return { index, drop: baseline - score, share: null };
    }),
  );
  const totalPositive = attributions.reduce((sum, a) => sum + Math.max(0, a.drop), 0);
  if (totalPositive > 0) {
    for (const a of attributions) {
      a.share = Math.max(0, a.drop) / totalPositive;
    }
  }
  return { baseline, chunks: attributions };
}

function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const match of text.toLowerCase().matchAll(WORD_RE)) {
    out.push(match[0]);
  }
  return out;
}
