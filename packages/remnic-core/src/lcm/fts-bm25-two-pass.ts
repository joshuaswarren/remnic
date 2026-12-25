/**
 * Zero-GPU two-pass SQLite FTS5 BM25 expansion for LCM recall (issue #15144).
 *
 * Pass 1 uses the caller's sanitized MATCH query. Rare non-query terms mined from
 * the top seed hits drive pass 2 to surface multi-hop neighbors without GPU
 * reranking or external retrieval.
 */

/** How many first-pass hits seed expansion-term extraction. */
export const FTS_BM25_TWO_PASS_SEED_HITS = 4;

const DEFAULT_MAX_EXPANSION_TERMS = 8;
const MIN_EXPANSION_TERM_LENGTH = 3;
const SECOND_PASS_SCORE_FACTOR = 0.9;

export type FtsRankedHitKey = {
  session_id: string;
  turn_index: number;
  /** Message rowid — the true dedupe identity. Two messages may legally share
   *  (session_id, turn_index), so hits dedupe by `id` whenever it is present. */
  id?: number;
};

export type FtsRankedHit = FtsRankedHitKey & {
  rank: number;
};

/**
 * Everything that cannot be part of a search word, in any script. `\w` is ASCII-only: it cuts
 * "caféine" into "caf"+"ine", words the index does not hold, and leaves nothing of a Russian or
 * Hindi query. Combining marks stay, because FTS5 splits a quoted word the way it split the text.
 */
export const FTS_NON_WORD = /[^\p{L}\p{M}\p{N}_\s]/gu;

function tokenizeExpansionTerms(text: string): string[] {
  return text
    .replace(FTS_NON_WORD, " ")
    .split(/\s+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length >= MIN_EXPANSION_TERM_LENGTH);
}

/**
 * Extract rare terms that appear in only one of the seed bodies (document
 * frequency 1) and are not part of the original query vocabulary.
 */
export function extractRareNonQueryTermsFromHitBodies(
  bodies: readonly string[],
  queryTermsLower: ReadonlySet<string>,
  stopwords: ReadonlySet<string>,
  options: { maxTerms?: number } = {},
): string[] {
  const maxTerms = options.maxTerms ?? DEFAULT_MAX_EXPANSION_TERMS;
  if (bodies.length === 0 || maxTerms <= 0) return [];

  const docFreq = new Map<string, number>();
  for (const body of bodies) {
    const seenInDoc = new Set<string>();
    for (const term of tokenizeExpansionTerms(body)) {
      if (queryTermsLower.has(term) || stopwords.has(term)) continue;
      if (seenInDoc.has(term)) continue;
      seenInDoc.add(term);
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }

  const rare = [...docFreq.entries()]
    .filter(([, df]) => df === 1)
    .map(([term]) => term)
    .sort((a, b) => b.length - a.length || a.localeCompare(b));

  return rare.slice(0, maxTerms);
}

/** Build an FTS5 OR query for the expansion pass (quoted tokens). */
export function buildSecondPassFtsQuery(expansionTerms: readonly string[]): string {
  const terms = expansionTerms
    .map((t) => t.trim())
    .filter((t) => t.length >= MIN_EXPANSION_TERM_LENGTH);
  if (terms.length === 0) return "";
  return terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

function hitKey(hit: FtsRankedHitKey): string {
  // Two distinct messages may share (session_id, turn_index); the rowid is the
  // real identity, with the composite turn key as the schema-free fallback.
  return hit.id !== undefined
    ? `m${hit.id}`
    : `${hit.session_id}${hit.turn_index}`;
}

/**
 * Merge two FTS ranked lists. Pass-1 hits win score ties; pass-2-only hits are
 * penalized slightly so direct query matches stay on top.
 */
export function mergeTwoPassRankedResults<H extends FtsRankedHit>(
  firstPass: readonly H[],
  secondPass: readonly H[],
  limit: number,
): H[] {
  if (limit <= 0) return [];
  const byKey = new Map<string, { hit: H; score: number }>();

  for (const row of firstPass) {
    const key = hitKey(row);
    const score = -row.rank;
    const existing = byKey.get(key);
    if (!existing || score > existing.score) {
      byKey.set(key, { hit: row, score });
    }
  }

  for (const row of secondPass) {
    const key = hitKey(row);
    const score = -row.rank * SECOND_PASS_SCORE_FACTOR;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { hit: row, score });
      continue;
    }
    if (score > existing.score) {
      byKey.set(key, { hit: row, score: Math.max(existing.score, score) });
    }
  }

  return [...byKey.values()]
    .sort((a, b) => b.score - a.score || a.hit.turn_index - b.hit.turn_index)
    .slice(0, limit)
    .map(({ hit, score }) => ({ ...hit, rank: -score }));
}