/**
 * Topic Extraction (Phase 4B)
 *
 * Extract key topics from all memories using TF-IDF weighting.
 * Runs as a batch process during consolidation.
 */

import type { MemoryFile, TopicScore } from "./types.js";
import { cjkBigrams } from "./utils/script-aware-text.js";

/** Stop words to exclude from topic extraction */
const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "have", "has", "had", "do", "does", "did", "will", "would", "could",
  "should", "may", "might", "must", "shall", "can", "need", "to", "of",
  "in", "for", "on", "with", "at", "by", "from", "as", "into", "through",
  "during", "before", "after", "above", "below", "between", "this", "that",
  "these", "those", "i", "me", "my", "we", "our", "you", "your", "he",
  "she", "it", "they", "them", "their", "what", "which", "who", "how",
  "when", "where", "why", "and", "but", "or", "if", "because", "so",
  "just", "about", "like", "also", "very", "really", "here", "there",
  "now", "then", "only", "even", "still", "already", "always", "never",
  "often", "sometimes", "usually", "well", "much", "more", "most", "some",
  "any", "all", "each", "every", "both", "few", "many", "other", "same",
  "such", "own", "than", "too", "very", "just", "over", "under", "again",
  "further", "once", "here", "there", "when", "where", "why", "how",
  "user", "agent", "memory", "fact", "preference", "using", "used", "use",
]);

/** Runs of lowercase Latin letters/digits/hyphens; the term shape `extractTopics` counts. */
const LATIN_TERM = /[a-z0-9-]+/g;

/** Shortest Latin term kept as a topic. */
const MIN_TOPIC_TERM_LENGTH = 3;

/** Aggregated TF-IDF inputs for one topic term. */
interface TopicTermStats {
  /** Number of documents containing the term. */
  docFreq: number;
  /** Sum over documents of the term's frequency in that document (Σ tf). */
  tfSum: number;
  /** Total raw occurrences across documents. */
  count: number;
}

/**
 * Calculate TF-IDF scores for terms across all memories.
 *
 * TF (term frequency) = count of term in document / total terms in document
 * IDF (inverse document frequency) = log(total documents / documents containing term)
 * TF-IDF = TF * IDF
 *
 * Terms with high TF-IDF are frequent in specific memories but rare overall.
 *
 * Single pass per memory: the scorer accumulates Σ tf and the document
 * frequency together, then multiplies by IDF once per term at the end
 * (Σ(tf · idf) = idf · Σ tf — IDF is constant across documents). The old
 * shape materialised a per-document term map array, an intermediate
 * `.replace/.split/.filter` chain and one `Math.log` per document-term pair,
 * which is what made topic extraction a multi-second event-loop block on
 * large corpora and pushed recall past its latency budget.
 */
export function extractTopics(memories: MemoryFile[], topN = 50): TopicScore[] {
  if (memories.length === 0) return [];

  const stats = new Map<string, TopicTermStats>();

  for (const memory of memories) {
    const termFreq = new Map<string, number>();
    let totalTerms = 0;

    // Latin terms: inline scan over the lowercased content — no
    // replace/split/filter intermediates per memory.
    const lowerContent = memory.content.toLowerCase();
    LATIN_TERM.lastIndex = 0;
    for (let match = LATIN_TERM.exec(lowerContent); match !== null; match = LATIN_TERM.exec(lowerContent)) {
      const term = match[0];
      if (term.length < MIN_TOPIC_TERM_LENGTH || STOP_WORDS.has(term)) continue;
      termFreq.set(term, (termFreq.get(term) ?? 0) + 1);
      totalTerms += 1;
    }
    // CJK bigrams so non-Latin memories contribute topics (issue #2192).
    for (const bigram of cjkBigrams(memory.content)) {
      termFreq.set(bigram, (termFreq.get(bigram) ?? 0) + 1);
      totalTerms += 1;
    }

    if (totalTerms === 0) continue;

    for (const [term, count] of termFreq) {
      const tf = count / totalTerms;
      const existing = stats.get(term);
      if (existing) {
        existing.docFreq += 1;
        existing.tfSum += tf;
        existing.count += count;
      } else {
        stats.set(term, { docFreq: 1, tfSum: tf, count });
      }
    }
  }

  const totalDocs = memories.length;
  const topics: TopicScore[] = [];
  for (const [term, entry] of stats) {
    topics.push({ term, score: entry.tfSum * Math.log(totalDocs / entry.docFreq), count: entry.count });
  }
  // Stable sort: equal-score terms keep first-seen insertion order.
  topics.sort((a, b) => b.score - a.score);
  const limit = Number.isNaN(topN) ? 0 : Math.max(0, Math.floor(topN));
  if (topics.length > limit) topics.length = limit;
  return topics;
}

/**
 * Compare two topic lists to find trending changes.
 * Returns topics that are new or significantly increased.
 */
export function findTrendingTopics(
  currentTopics: TopicScore[],
  previousTopics: TopicScore[],
  threshold: number = 0.5,
): { rising: TopicScore[]; falling: TopicScore[] } {
  const prevMap = new Map(previousTopics.map((t) => [t.term, t.score]));
  const currMap = new Map(currentTopics.map((t) => [t.term, t.score]));

  const rising: TopicScore[] = [];
  const falling: TopicScore[] = [];

  for (const topic of currentTopics) {
    const prevScore = prevMap.get(topic.term) ?? 0;
    const change = topic.score - prevScore;

    if (change > threshold) {
      rising.push({ ...topic, score: change });
    }
  }

  for (const topic of previousTopics) {
    const currScore = currMap.get(topic.term) ?? 0;
    const change = topic.score - currScore;

    if (change > threshold && currScore < topic.score * 0.5) {
      falling.push({ ...topic, score: change });
    }
  }

  return {
    rising: rising.sort((a, b) => b.score - a.score).slice(0, 10),
    falling: falling.sort((a, b) => b.score - a.score).slice(0, 10),
  };
}
