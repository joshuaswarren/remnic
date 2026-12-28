/**
 * Claim-Grouped Recall Deduplication (Breakthrough #2 — Living Truth Recall).
 *
 * Groups recall candidates by their underlying claim BEFORE truncating to the
 * top-K recall slots so a single query never burns all 5 slots on near-duplicate
 * copies of the same rule or fact.
 *
 * Design invariants:
 *   - Pure, deterministic, no IO, never mutates input arrays or objects.
 *   - Preserves predecessor <-> successor transition pairs when
 *     `preserveTransitions` is true (state-view / `as_of` / change-intent).
 *   - Prefers active/current candidates over superseded copies, and higher
 *     effective relevance score on ties.
 */

import { normalizeRecallTokens } from "./recall-tokenization.js";

export interface ClaimDedupCandidate {
  id?: string;
  docid?: string;
  path?: string;
  snippet: string;
  score: number;
  effectiveScore?: number;
  status?: string;
  stateLabel?: string;
  namespace?: string;
  supersededBy?: string;
  supersedes?: string;
}

export interface ClaimDedupOptions {
  /** Similarity threshold in [0, 1] above which two candidates represent the same claim. Default 0.72. */
  similarityThreshold?: number;
  /** When true (state-view / change-intent), never collapse a predecessor<->successor transition pair. */
  preserveTransitions?: boolean;
  /**
   * Return only the first `limit` claims, exactly as the full pass would order and represent them.
   * Comparing every candidate with every claim blocks the event loop for minutes on a pool of 100k+.
   * `collapsedCount` and `groupSizes` then leave out the candidates that could not change the result.
   */
  limit?: number;
}

export interface ClaimDedupResult<T extends ClaimDedupCandidate> {
  results: T[];
  collapsedCount: number;
  /** Winner key -> total number of candidates grouped under that claim. */
  groupSizes: Map<string, number>;
}

export const DEFAULT_CLAIM_DEDUP_THRESHOLD = 0.72;

const BOILERPLATE_PREFIX_RE =
  /^(?:\[(?:fact|rule|preference|decision|note|episode|entity|m:[0-9a-f]+)\] ?|(?:rule|fact|preference|note|policy|standing): ?)+/i;
const HANDLE_TOKEN_RE = /\[m:[0-9a-fA-F]{4,}\]/g;
const LEADING_FILLER_RE =
  /^(?:from now on|going forward|remember to|make sure to|actually|note that)[,:]? /i;

function stripClaimBoilerplate(text: string): string {
  return text
    .replace(HANDLE_TOKEN_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(BOILERPLATE_PREFIX_RE, "")
    .replace(LEADING_FILLER_RE, "")
    .trim();
}

export function canonicalClaimKey(text: string): string {
  return stripClaimBoilerplate(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function canonicalClaimTokens(text: string): Set<string> {
  const cleaned = stripClaimBoilerplate(text);
  return new Set(normalizeRecallTokens(cleaned));
}

export function computeClaimSimilarity(
  tokensA: ReadonlySet<string>,
  tokensB: ReadonlySet<string>,
): number {
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let intersection = 0;
  const smaller = tokensA.size <= tokensB.size ? tokensA : tokensB;
  const larger = tokensA.size <= tokensB.size ? tokensB : tokensA;
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  return similarityFromOverlap(tokensA.size, tokensB.size, intersection);
}

/** Containment only applies to comparable-length paraphrases, not a short claim embedded in a log. */
function similarityFromOverlap(sizeA: number, sizeB: number, intersection: number): number {
  if (intersection === 0) return 0;
  const jaccard = intersection / (sizeA + sizeB - intersection);
  const minSize = Math.min(sizeA, sizeB);
  const comparableLength = Math.max(sizeA, sizeB) <= minSize * 1.6;
  const containment = minSize >= 4 && comparableLength ? intersection / minSize : 0;
  return Math.max(jaccard, containment * 0.92);
}

function candidateId(c: ClaimDedupCandidate): string {
  return c.id ?? c.docid ?? c.path ?? "";
}

function isTransitionPair(a: ClaimDedupCandidate, b: ClaimDedupCandidate): boolean {
  const idA = candidateId(a);
  const idB = candidateId(b);
  if (!idA || !idB) return false;
  if (a.supersededBy && a.supersededBy === idB) return true;
  if (b.supersededBy && b.supersededBy === idA) return true;
  if (a.supersedes && a.supersedes === idB) return true;
  if (b.supersedes && b.supersedes === idA) return true;
  return false;
}

function isSupersededCandidate(c: ClaimDedupCandidate): boolean {
  return c.status === "superseded" || c.stateLabel === "historical" || Boolean(c.supersededBy);
}

function isAuditRecordCandidate(c: ClaimDedupCandidate): boolean {
  const candidatePath = (c.path ?? "").toLowerCase();
  if (candidatePath.includes("/corrections/") || candidatePath.includes("/correction-")) {
    return true;
  }
  const id = (c.id ?? c.docid ?? "").toLowerCase();
  if (id.startsWith("correction-")) return true;
  return /^correction plan /i.test((c.snippet ?? "").trim());
}

function candidateRankScore(c: ClaimDedupCandidate): number {
  if (c.effectiveScore !== undefined && Number.isFinite(c.effectiveScore)) {
    return c.effectiveScore;
  }
  return Number.isFinite(c.score) ? c.score : 0;
}

function shouldReplaceRepresentative<T extends ClaimDedupCandidate>(
  current: T,
  challenger: T,
): boolean {
  const currentSuperseded = isSupersededCandidate(current);
  const challengerSuperseded = isSupersededCandidate(challenger);
  if (currentSuperseded && !challengerSuperseded) return true;
  if (!currentSuperseded && challengerSuperseded) return false;
  return candidateRankScore(challenger) > candidateRankScore(current);
}

/**
 * Collapse near-duplicate recall candidates representing the same underlying
 * claim into a single best representative, preserving upstream order of first
 * appearance and optionally preserving predecessor<->successor transition pairs.
 */
export function deduplicateRecallCandidatesByClaim<T extends ClaimDedupCandidate>(
  candidates: readonly T[],
  options: ClaimDedupOptions = {},
): ClaimDedupResult<T> {
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  if (limit <= 0) return { results: [], collapsedCount: 0, groupSizes: new Map() };
  if (!Array.isArray(candidates) || candidates.length <= 1) {
    const groupSizes = new Map<string, number>();
    if (candidates.length === 1) {
      groupSizes.set(candidateId(candidates[0]) || "0", 1);
    }
    return {
      results: [...candidates],
      collapsedCount: 0,
      groupSizes,
    };
  }

  const threshold =
    options.similarityThreshold !== undefined && Number.isFinite(options.similarityThreshold)
      ? Math.max(0.5, Math.min(1, options.similarityThreshold))
      : DEFAULT_CLAIM_DEDUP_THRESHOLD;
  const preserveTransitions = options.preserveTransitions === true;

  interface ClaimGroup {
    representative: T;
    audit: boolean;
    key: string;
    tokens: Set<string>;
    size: number;
  }

  const groups: ClaimGroup[] = [];
  let collapsedCount = 0;
  // Once `limit` claims exist, a candidate can only matter by replacing the representative of one of them.
  const canStillMatter = (candidate: T): boolean =>
    groups.length < limit || groups.some((group) => shouldReplaceRepresentative(group.representative, candidate));

  const groupsByKey = new Map<string, Set<number>>();
  const groupsByToken = new Map<string, Set<number>>();
  const indexGroup = (ordinal: number, key: string, tokens: Set<string>): void => {
    let byKey = groupsByKey.get(key);
    if (!byKey) groupsByKey.set(key, (byKey = new Set()));
    byKey.add(ordinal);
    for (const token of tokens) {
      let byToken = groupsByToken.get(token);
      if (!byToken) groupsByToken.set(token, (byToken = new Set()));
      byToken.add(ordinal);
    }
  };
  const unindexGroup = (ordinal: number, key: string, tokens: Set<string>): void => {
    groupsByKey.get(key)?.delete(ordinal);
    for (const token of tokens) groupsByToken.get(token)?.delete(ordinal);
  };
  const overlaps: number[] = [];
  const touched: number[] = [];
  let saturatedHits = 0;
  let indexDisabled = false;

  /** Each token occurs once per set, so each posting contributes exactly one shared token. */
  const collectHits = (key: string, tokens: Set<string>): void => {
    if (tokens.size >= 3) {
      for (const token of tokens) {
        const postings = groupsByToken.get(token);
        if (!postings) continue;
        for (const ordinal of postings) {
          if (overlaps[ordinal] === 0) touched.push(ordinal);
          overlaps[ordinal]! += 1;
        }
      }
    }
    const exact = groupsByKey.get(key);
    if (exact) {
      for (const ordinal of exact) {
        if (overlaps[ordinal] === 0) touched.push(ordinal);
      }
    }
  };

  for (const candidate of candidates) {
    if (!canStillMatter(candidate)) continue;
    const snippet = candidate.snippet ?? "";
    const key = canonicalClaimKey(snippet);
    const tokens = canonicalClaimTokens(snippet);

    const candidateIsAudit = isAuditRecordCandidate(candidate);
    let matchedOrdinal = groups.length;
    if (tokens.size >= 3 || key.length >= 16) {
      const indexed = !indexDisabled;
      if (indexed) {
        collectHits(key, tokens);
        saturatedHits = touched.length * 2 > groups.length ? saturatedHits + 1 : 0;
        indexDisabled = saturatedHits >= 32;
      }
      const count = indexed ? touched.length : groups.length;
      for (let i = 0; i < count; i += 1) {
        const ordinal = indexed ? touched[i]! : i;
        let intersection = 0;
        if (indexed) {
          intersection = overlaps[ordinal]!;
          overlaps[ordinal] = 0;
          if (ordinal >= matchedOrdinal) continue;
        }
        const group = groups[ordinal]!;
        if (group.audit !== candidateIsAudit) continue;
        if (preserveTransitions && isTransitionPair(group.representative, candidate)) continue;
        if (group.key !== key) {
          if (tokens.size < 3 || group.tokens.size < 3) continue;
          const similarity = indexed
            ? similarityFromOverlap(group.tokens.size, tokens.size, intersection)
            : computeClaimSimilarity(group.tokens, tokens);
          if (similarity < threshold) continue;
        }
        matchedOrdinal = ordinal;
        if (!indexed) break;
      }
      touched.length = 0;
    }

    if (matchedOrdinal === groups.length) {
      if (groups.length >= limit) continue;
      if (!indexDisabled) {
        indexGroup(groups.length, key, tokens);
        overlaps.push(0);
      }
      groups.push({
        representative: candidate,
        audit: candidateIsAudit,
        key,
        tokens,
        size: 1,
      });
      continue;
    }

    const matchedGroup = groups[matchedOrdinal]!;
    matchedGroup.size += 1;
    collapsedCount += 1;
    if (shouldReplaceRepresentative(matchedGroup.representative, candidate)) {
      if (!indexDisabled) unindexGroup(matchedOrdinal, matchedGroup.key, matchedGroup.tokens);
      matchedGroup.representative = candidate;
      matchedGroup.key = key;
      matchedGroup.tokens = tokens;
      if (!indexDisabled) indexGroup(matchedOrdinal, key, tokens);
    }
  }

  const groupSizes = new Map<string, number>();
  const results = groups.map((group, idx) => {
    const id = candidateId(group.representative) || String(idx);
    groupSizes.set(id, group.size);
    return group.representative;
  });

  return { results, collapsedCount, groupSizes };
}
