/**
 * Near-duplicate detection for the governance review queue: an active memory
 * whose words mostly repeat an earlier, preferred memory of the same category.
 */

import type { MemoryFile } from "../types.js";
import { buildJaccardCandidateIndex } from "../utils/jaccard-candidate-index.js";

const SEMANTIC_DUPLICATE_MIN_TOKENS = 6;
const SEMANTIC_DUPLICATE_MIN_JACCARD = 0.66;
const SEMANTIC_DUPLICATE_MIN_LENGTH_RATIO = 0.6;

export interface SemanticDuplicatePair {
  /** The memory proposed for review. */
  candidate: MemoryFile;
  /** The preferred memory it repeats. */
  canonical: MemoryFile;
}

export function normalizeContent(content: string): string {
  return content.trim().replace(/\s+/g, " ").toLowerCase();
}

export function compareCanonicalPreference(left: MemoryFile, right: MemoryFile): number {
  if (left.frontmatter.confidence !== right.frontmatter.confidence) {
    return (right.frontmatter.confidence ?? 0) - (left.frontmatter.confidence ?? 0);
  }
  return left.frontmatter.created.localeCompare(right.frontmatter.created);
}

function tokenizeSemanticContent(content: string): Set<string> {
  return new Set(
    normalizeContent(content)
      .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
      .split(" ")
      .filter((token) => token.length >= 4),
  );
}

function jaccardSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  const smaller = left.size <= right.size ? left : right;
  const larger = smaller === left ? right : left;
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function sameSemanticDuplicateScope(left: MemoryFile, right: MemoryFile): boolean {
  if (left.frontmatter.category !== right.frontmatter.category) return false;
  const leftEntityRef = left.frontmatter.entityRef?.trim();
  const rightEntityRef = right.frontmatter.entityRef?.trim();
  if (leftEntityRef && rightEntityRef && leftEntityRef !== rightEntityRef) return false;
  return true;
}

/**
 * Each memory is paired with the most preferred earlier memory it repeats, if
 * any. A memory is scored only against the earlier memories that share one of
 * its rarest words, so the work grows with the number of look-alikes rather
 * than with the square of the store.
 */
export function findSemanticDuplicatePairs(activeMemories: MemoryFile[]): SemanticDuplicatePair[] {
  const ordered = [...activeMemories].sort(compareCanonicalPreference);
  // Looked up by id, as before: two files that carry one id share the later file's words.
  const tokensById = new Map<string, Set<string>>();
  for (const memory of ordered) {
    tokensById.set(memory.frontmatter.id, tokenizeSemanticContent(memory.content));
  }
  const tokens = ordered.map((memory) => {
    const memoryTokens = tokensById.get(memory.frontmatter.id);
    return memoryTokens && memoryTokens.size >= SEMANTIC_DUPLICATE_MIN_TOKENS ? memoryTokens : null;
  });
  const lookAlikes = buildJaccardCandidateIndex(tokens, SEMANTIC_DUPLICATE_MIN_JACCARD, {
    partitionOf: (index) => ordered[index].frontmatter.category,
  });

  // Memories with the same normalized content share a number. Each memory is
  // normalized at most once, and only if it has a look-alike to be compared with.
  const numberByContent = new Map<string, number>();
  const contentNumbers = new Int32Array(ordered.length).fill(-1);
  const contentNumberAt = (index: number): number => {
    if (contentNumbers[index] === -1) {
      const normalized = normalizeContent(ordered[index].content);
      const known = numberByContent.get(normalized);
      contentNumbers[index] = known ?? numberByContent.size;
      if (known === undefined) numberByContent.set(normalized, numberByContent.size);
    }
    return contentNumbers[index];
  };

  const pairs: SemanticDuplicatePair[] = [];
  const claimed = new Set<string>();

  for (let candidateIndex = 1; candidateIndex < ordered.length; candidateIndex += 1) {
    const candidate = ordered[candidateIndex];
    if (claimed.has(candidate.frontmatter.id)) continue;
    const candidateTokens = tokens[candidateIndex];
    if (!candidateTokens) continue;

    for (const canonicalIndex of lookAlikes.before(candidateIndex)) {
      const canonical = ordered[canonicalIndex];
      if (!sameSemanticDuplicateScope(canonical, candidate)) continue;
      const canonicalTokens = tokens[canonicalIndex];
      if (!canonicalTokens) continue;

      const shorter = Math.min(candidateTokens.size, canonicalTokens.size);
      const longer = Math.max(candidateTokens.size, canonicalTokens.size);
      if (shorter / longer < SEMANTIC_DUPLICATE_MIN_LENGTH_RATIO) continue;
      // Exact copies belong to the exact-duplicate rule. Checked before the
      // words are scored: every copy of one memory is a look-alike of every
      // other, and a number compare is all a pair of copies should cost.
      if (contentNumberAt(canonicalIndex) === contentNumberAt(candidateIndex)) continue;
      if (jaccardSimilarity(candidateTokens, canonicalTokens) < SEMANTIC_DUPLICATE_MIN_JACCARD) continue;

      pairs.push({ candidate, canonical });
      claimed.add(candidate.frontmatter.id);
      break;
    }
  }

  return pairs;
}
