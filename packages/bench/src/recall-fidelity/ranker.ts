/**
 * Deterministic recall ranker for the frozen Remnic memory fixture (G07).
 *
 * BM25-lite over weighted term frequencies (title and entity tokens count
 * double, body tokens single) with a fixed stopword list, fixed k1/b, and a
 * fixed tie-break (score descending, then memory id ascending). No
 * embeddings, no reranker, no network, no wall-clock inputs: the same fixture
 * and query text always produce the same ranking on every machine, which is
 * what makes the swap replay assertion comparable across runs and CI.
 *
 * This ranks the frozen index only. It is not the production recall pipeline
 * and makes no claim about live retrieval quality; it exists so the replay
 * gate can detect any change that makes recall behavior drift from the
 * frozen fixture or become swap-dependent.
 */

import type { FrozenMemoryFixture, FrozenQueryRecord } from "./frozen-fixture.js";

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const TITLE_TOKEN_WEIGHT = 2;
const ENTITY_TOKEN_WEIGHT = 2;
const BODY_TOKEN_WEIGHT = 1;

const STOPWORD_LIST = [
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "for",
  "with",
  "is",
  "are",
  "was",
  "were",
  "it",
  "its",
  "as",
  "at",
  "by",
  "be",
  "this",
  "that",
  "from",
  "get",
  "gets",
] as const;
const STOPWORDS: ReadonlySet<string> = new Set(STOPWORD_LIST);

export function tokenizeForRecall(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0 && !STOPWORDS.has(token));
}

export interface RankedFrozenMemory {
  id: string;
  score: number;
}

interface MemoryTermStats {
  id: string;
  /** Weighted term frequency per token. */
  termFrequency: Map<string, number>;
  /** Total weighted token count for the length normalization. */
  weightedLength: number;
}

interface FixtureIndex {
  memories: MemoryTermStats[];
  documentFrequency: Map<string, number>;
  averageWeightedLength: number;
}

function buildIndex(fixture: FrozenMemoryFixture): FixtureIndex {
  const memories: MemoryTermStats[] = [];
  const documentFrequency = new Map<string, number>();
  let totalWeightedLength = 0;

  for (const memory of fixture.memories) {
    const termFrequency = new Map<string, number>();
    const addTokens = (text: string, weight: number): void => {
      for (const token of tokenizeForRecall(text)) {
        termFrequency.set(token, (termFrequency.get(token) ?? 0) + weight);
      }
    };
    addTokens(memory.title, TITLE_TOKEN_WEIGHT);
    for (const entity of memory.entities) addTokens(entity, ENTITY_TOKEN_WEIGHT);
    addTokens(memory.body, BODY_TOKEN_WEIGHT);

    let weightedLength = 0;
    for (const tf of termFrequency.values()) weightedLength += tf;
    for (const token of termFrequency.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
    memories.push({ id: memory.id, termFrequency, weightedLength });
    totalWeightedLength += weightedLength;
  }

  const averageWeightedLength = memories.length > 0 ? totalWeightedLength / memories.length : 0;
  return { memories, documentFrequency, averageWeightedLength };
}

/**
 * Ranks the fixture's memories for one query and returns the top-k ids with
 * their BM25 scores. Zero-score memories are never ranked; ties resolve by
 * id ascending so the order is total and stable.
 */
export function rankFrozenMemories(fixture: FrozenMemoryFixture, queryText: string, k: number): RankedFrozenMemory[] {
  const index = buildIndex(fixture);
  const queryTokens = tokenizeForRecall(queryText);
  const totalDocuments = index.memories.length;

  const scored: RankedFrozenMemory[] = [];
  for (const memory of index.memories) {
    let score = 0;
    const seen = new Set<string>();
    for (const token of queryTokens) {
      if (seen.has(token)) continue;
      seen.add(token);
      const tf = memory.termFrequency.get(token);
      if (tf === undefined || tf <= 0) continue;
      const df = index.documentFrequency.get(token) ?? 0;
      const idf = Math.log(1 + (totalDocuments - df + 0.5) / (df + 0.5));
      const lengthNorm = BM25_K1 * (1 - BM25_B + BM25_B * (memory.weightedLength / index.averageWeightedLength));
      score += idf * ((tf * (BM25_K1 + 1)) / (tf + lengthNorm));
    }
    if (score > 0) scored.push({ id: memory.id, score });
  }

  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  return scored.slice(0, Math.max(0, k));
}

/** Replays every fixture query and returns its top-k ranked memory ids. */
export function replayFixtureQueries(
  fixture: FrozenMemoryFixture
): Array<{ query: FrozenQueryRecord; rankedIds: string[] }> {
  return fixture.queries.map((query) => ({
    query,
    rankedIds: rankFrozenMemories(fixture, query.text, query.k).map((entry) => entry.id),
  }));
}
