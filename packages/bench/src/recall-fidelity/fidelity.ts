/**
 * Recall fidelity scoring and machine-readable assertions for the
 * base-model swap replay (G07).
 *
 * One assertion per swap model: replay the frozen Remnic memory fixture,
 * compare each query's replayed top-k ranking against the frozen expected
 * ranking, and emit `{ pass, score }` plus per-query detail. The aggregate
 * score is the mean per-query Dice overlap of the two top-k id lists. Dice
 * compares id SETS, not rank order: a score of 1 means both rankings hold
 * the same ids, possibly in a different order — rank order is not checked.
 * The default threshold is 1 — the done condition is that both swaps match
 * the frozen fixture.
 *
 * What this proves and what it does not: the assertion gates drift in the
 * standalone fixture replay. The recall ranker never consults the base
 * model id — the swap id on the assertion is provenance only — so the two
 * swap assertions must agree, and any drift of the replayed rankings from
 * the frozen fixture fails the gate. Because the harness does not exercise
 * production recall, it cannot detect swap-dependence in model-specific or
 * production recall behavior, and it makes no claim about live LLM answer
 * quality.
 */

import { hashFrozenMemoryFixture } from "./frozen-fixture.js";
import type { FrozenMemoryFixture } from "./frozen-fixture.js";
import { replayFixtureQueries } from "./ranker.js";

export const SWAP_REPLAY_FIDELITY_ASSERTION_ID = "remnic-recall-fidelity";

/** The base-model swaps the replay gate covers (G07 done condition). */
export const SWAP_REPLAY_FIDELITY_MODELS = ["llama-3-8b", "qwen-2-7b"] as const;

export type SwapReplayModel = (typeof SWAP_REPLAY_FIDELITY_MODELS)[number];

export const SWAP_REPLAY_FIDELITY_DEFAULT_MIN_SCORE = 1;

export interface SwapReplayQueryAssertion {
  queryId: string;
  k: number;
  score: number;
  pass: boolean;
  /** Top-k ids the replay produced, in rank order. */
  replayedIds: string[];
  /** Top-k ids frozen in the fixture, in rank order. */
  expectedIds: string[];
}

export interface SwapReplayFidelityAssertion {
  schemaVersion: 1;
  assertion: typeof SWAP_REPLAY_FIDELITY_ASSERTION_ID;
  swapModel: string;
  fixtureId: string;
  fixtureSha256: string;
  memoryCount: number;
  queryCount: number;
  /** Mean per-query Dice overlap in [0, 1], rounded to 4 decimals. */
  score: number;
  /** Minimum aggregate score for the assertion to pass. */
  threshold: number;
  pass: boolean;
  perQuery: SwapReplayQueryAssertion[];
}

export function roundFidelityScore(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Dice overlap of two ranked id lists: 2 * shared ids / (both lengths).
 * Two empty lists count as an exact match (nothing was ranked on either
 * side, so the replay matched the fixture).
 */
export function diceOverlap(replayedIds: readonly string[], expectedIds: readonly string[]): number {
  const expected = new Set(expectedIds);
  const replayed = new Set(replayedIds);
  const denominator = replayed.size + expected.size;
  if (denominator === 0) return 1;
  let shared = 0;
  for (const id of replayed) {
    if (expected.has(id)) shared += 1;
  }
  return (2 * shared) / denominator;
}

/**
 * Normalizes `--model` input into the supported swap list. Returns the full
 * default set for no input. Rejects unknown or duplicate ids instead of
 * silently scoring a model the gate does not cover.
 */
export function normalizeSwapModels(
  raw: readonly string[] | undefined
): { kind: "ok"; models: SwapReplayModel[] } | { kind: "invalid"; message: string } {
  if (raw === undefined || raw.length === 0) {
    return { kind: "ok", models: [...SWAP_REPLAY_FIDELITY_MODELS] };
  }
  const models: SwapReplayModel[] = [];
  for (const entry of raw) {
    const normalized = entry.trim().toLowerCase();
    const known = SWAP_REPLAY_FIDELITY_MODELS.find((model) => model === normalized);
    if (known === undefined) {
      return {
        kind: "invalid",
        message: `unknown swap model "${entry}"; the replay gate covers: ${[...SWAP_REPLAY_FIDELITY_MODELS].join(", ")}`,
      };
    }
    if (models.includes(known)) {
      return { kind: "invalid", message: `duplicate swap model "${entry}"` };
    }
    models.push(known);
  }
  return { kind: "ok", models };
}

/** Builds the machine-readable fidelity assertion for one swap model. */
export function buildSwapReplayAssertion(
  fixture: FrozenMemoryFixture,
  swapModel: SwapReplayModel,
  minScore: number = SWAP_REPLAY_FIDELITY_DEFAULT_MIN_SCORE
): SwapReplayFidelityAssertion {
  const perQuery = replayFixtureQueries(fixture).map(({ query, rankedIds }) => {
    const score = roundFidelityScore(diceOverlap(rankedIds, query.expectedIds));
    return {
      queryId: query.id,
      k: query.k,
      score,
      pass: score >= minScore,
      replayedIds: rankedIds,
      expectedIds: [...query.expectedIds],
    };
  });
  const aggregate =
    perQuery.length > 0
      ? roundFidelityScore(perQuery.reduce((sum, entry) => sum + entry.score, 0) / perQuery.length)
      : 1;
  return {
    schemaVersion: 1,
    assertion: SWAP_REPLAY_FIDELITY_ASSERTION_ID,
    swapModel,
    fixtureId: fixture.fixtureId,
    fixtureSha256: hashFrozenMemoryFixture(fixture),
    memoryCount: fixture.memories.length,
    queryCount: fixture.queries.length,
    score: aggregate,
    threshold: minScore,
    pass: aggregate >= minScore && perQuery.every((entry) => entry.pass),
    perQuery,
  };
}

/** Builds one assertion per requested swap model, in the given order. */
export function buildSwapReplayAssertions(
  fixture: FrozenMemoryFixture,
  swapModels: readonly SwapReplayModel[],
  minScore: number = SWAP_REPLAY_FIDELITY_DEFAULT_MIN_SCORE
): SwapReplayFidelityAssertion[] {
  return swapModels.map((swapModel) => buildSwapReplayAssertion(fixture, swapModel, minScore));
}
