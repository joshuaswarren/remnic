import { containsPhrase } from "./entity-retrieval-boundaries.js";
import { normalizeEntityText } from "./entity-schema.js";

function isAsciiLowerAlnumSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || code === 0x20) {
      continue;
    }
    return false;
  }
  return true;
}

interface NormalizedEntityText {
  normalized: string;
  isAscii: boolean;
}

// Fast-path equivalent of normalizeEntityText(value) for pure-ASCII strings:
// ASCII has no NFC decompositions and its [\p{L}\p{M}\p{N}] subset is strictly
// [A-Za-z0-9]. Non-ASCII inputs fall back to normalizeEntityText verbatim.
function normalizeEntityTextFast(value: string): NormalizedEntityText {
  const len = value.length;
  if (len === 0) return { normalized: "", isAscii: true };
  let needsLower = false;
  let needsPunctNorm = false;
  let prevSpace = true;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x80) {
      const normalized = normalizeEntityText(value);
      return { normalized, isAscii: isAsciiLowerAlnumSpace(normalized) };
    }
    if ((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39)) {
      prevSpace = false;
    } else if (code >= 0x41 && code <= 0x5a) {
      needsLower = true;
      prevSpace = false;
    } else if (code === 0x20 && !prevSpace && i + 1 < len) {
      prevSpace = true;
    } else {
      needsPunctNorm = true;
    }
  }
  if (!needsPunctNorm) {
    return { normalized: needsLower ? value.toLowerCase() : value, isAscii: true };
  }
  const lower = needsLower ? value.toLowerCase() : value;
  let out = "";
  let spanStart = -1;
  for (let i = 0; i < len; i += 1) {
    const code = lower.charCodeAt(i);
    const isAlnum = (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
    if (isAlnum) {
      if (spanStart < 0) spanStart = i;
    } else if (spanStart >= 0) {
      out = out.length === 0 ? lower.slice(spanStart, i) : `${out} ${lower.slice(spanStart, i)}`;
      spanStart = -1;
    }
  }
  if (spanStart >= 0) {
    out = out.length === 0 ? lower.slice(spanStart, len) : `${out} ${lower.slice(spanStart, len)}`;
  }
  return { normalized: out, isAscii: true };
}

function splitAsciiNormalizedTokens(normalized: string): string[] {
  if (!normalized) return [];
  const tokens: string[] = [];
  let start = 0;
  const len = normalized.length;
  for (let i = 0; i <= len; i += 1) {
    if (i === len || normalized.charCodeAt(i) === 0x20) {
      if (i - start >= 2) {
        tokens.push(normalized.slice(start, i));
      }
      start = i + 1;
    }
  }
  return tokens;
}

function countNormalizedWords(normalized: string): number {
  if (!normalized) return 0;
  let words = 1;
  let inSpace = false;
  for (let i = 0; i < normalized.length; i += 1) {
    const isSpace = normalized.charCodeAt(i) === 0x20;
    if (isSpace) {
      inSpace = true;
    } else if (inSpace) {
      words += 1;
      inSpace = false;
    }
  }
  return words;
}

// Fast-path equivalent of containsPhrase(haystack, needle) when both strings
// are already normalized ASCII `[a-z0-9 ]+`: no Unicode/Japanese/Korean
// particle boundaries can exist, so valid phrase boundaries are strictly
// string start/end or ASCII space (0x20).
function containsAsciiPhrase(haystack: string, needle: string): boolean {
  const needleLen = needle.length;
  const haystackLen = haystack.length;
  if (needleLen === 0 || needleLen > haystackLen) return false;
  let offset = haystack.indexOf(needle);
  while (offset >= 0) {
    const end = offset + needleLen;
    if (
      (offset === 0 || haystack.charCodeAt(offset - 1) === 0x20) &&
      (end === haystackLen || haystack.charCodeAt(end) === 0x20)
    ) {
      return true;
    }
    offset = haystack.indexOf(needle, end);
  }
  return false;
}

export function tokenize(value: string): string[] {
  return normalizeEntityText(value)
    .split(/\s+/)
    .filter((token) => token.length >= 2);
}

/** The query side of alias scoring, computed once per query, not once per alias (COS-666). */
export interface AliasQuery {
  normalized: string;
  tokens: Set<string>;
  isAscii?: boolean;
}

export function prepareAliasQuery(query: string): AliasQuery {
  const { normalized, isAscii } = normalizeEntityTextFast(query);
  const tokenList = isAscii ? splitAsciiNormalizedTokens(normalized) : tokenize(normalized);
  return { normalized, tokens: new Set(tokenList), isAscii };
}

/** The alias side of the score, normalized once per index entry instead of
 * once per (query × alias) pair — the entity index is immutable for a recall,
 * so callers cache these per index. */
export interface PreparedAlias {
  alias: string;
  normalized: string;
  tokens: string[];
  tokenIsDistinctive: boolean[];
  phraseEligible: boolean;
  phraseBonus: number;
  isAscii: boolean;
}

export function prepareAlias(alias: string): PreparedAlias {
  const { normalized, isAscii } = normalizeEntityTextFast(alias);
  // For non-ASCII inputs, tokenize() re-normalizes its input and that second
  // pass is NOT a no-op: NFC runs before lowercasing, so "J̌" normalizes to
  // decomposed "ǰ", then lowercases — only the second normalize composes it
  // to "ǰ". Pure ASCII `[a-z0-9 ]+` is already NFC + lowercased + single-spaced.
  const tokens = isAscii ? splitAsciiNormalizedTokens(normalized) : tokenize(normalized);
  const tokenIsDistinctive = tokens.map((token) => !isAliasAffixToken(token));
  const phraseEligible = tokens.length === 0 || tokenIsDistinctive.some(Boolean);
  const phraseBonus = normalized ? 8 + Math.min(countNormalizedWords(normalized), 3) : 0;
  return {
    alias,
    normalized,
    tokens,
    tokenIsDistinctive,
    phraseEligible,
    phraseBonus,
    isAscii,
  };
}

export function scoreAliasMatch(query: AliasQuery, alias: string): number {
  return scorePreparedAliasMatch(query, prepareAlias(alias));
}

export function scorePreparedAliasMatch(query: AliasQuery, prepared: PreparedAlias): number {
  const normalizedAlias = prepared.normalized;
  if (!normalizedAlias) return 0;
  if (query.normalized === normalizedAlias) return 10;

  const aliasTokens = prepared.tokens;
  const tokenCount = aliasTokens.length;
  const distinctiveFlags = prepared.tokenIsDistinctive;

  // Fast path when both query and alias are normalized ASCII `[a-z0-9 ]+`:
  // any phrase hit requires every >=2-char alias word to appear in
  // query.tokens, so checking token overlap first skips containsPhrase on
  // the overwhelming majority of non-matching pairs with zero allocations.
  if (query.isAscii && prepared.isAscii) {
    if (tokenCount === 0) {
      return prepared.phraseEligible && containsAsciiPhrase(query.normalized, normalizedAlias)
        ? prepared.phraseBonus
        : 0;
    }
    let overlap = 0;
    let hasDistinctiveOverlap = false;
    const queryTokens = query.tokens;
    for (let i = 0; i < tokenCount; i += 1) {
      if (queryTokens.has(aliasTokens[i])) {
        overlap += 1;
        if (!hasDistinctiveOverlap && distinctiveFlags[i]) {
          hasDistinctiveOverlap = true;
        }
      }
    }
    if (overlap === 0) return 0;
    if (overlap === tokenCount && prepared.phraseEligible && containsAsciiPhrase(query.normalized, normalizedAlias)) {
      return prepared.phraseBonus;
    }
    if (tokenCount > 1 && !hasDistinctiveOverlap) return 0;
    return overlap;
  }

  // Non-ASCII or hand-constructed AliasQuery: preserve exact Unicode/CJK
  // particle boundary semantics via containsPhrase while still avoiding
  // per-pair allocations on the token-overlap path.
  if (prepared.phraseEligible && containsPhrase(query.normalized, normalizedAlias)) {
    return prepared.phraseBonus;
  }
  if (tokenCount === 0) return 0;
  let overlap = 0;
  let hasDistinctiveOverlap = false;
  const queryTokens = query.tokens;
  for (let i = 0; i < tokenCount; i += 1) {
    if (queryTokens.has(aliasTokens[i])) {
      overlap += 1;
      if (!hasDistinctiveOverlap && distinctiveFlags[i]) {
        hasDistinctiveOverlap = true;
      }
    }
  }
  if (overlap === 0) return 0;
  if (tokenCount > 1 && !hasDistinctiveOverlap) return 0;
  return overlap;
}

/**
 * Tokens that look like type prefixes / generic role identifiers and
 * therefore should not, on their own, count as evidence that a
 * multi-token alias matches a query (#682 PR 2/3 R-2).
 *
 * Kept as a small explicit list rather than a regex so additions are
 * deliberate. The list mirrors the entity types listed in
 * `entity-schema.ts` plus the most common generic role identifiers
 * that frequently appear as the leading token of a display name.
 */
const ALIAS_AFFIX_TOKENS = new Set<string>([
  "person",
  "people",
  "user",
  "users",
  "team",
  "teams",
  "project",
  "projects",
  "topic",
  "topics",
  "org",
  "orgs",
  "organization",
  "organizations",
  "company",
  "companies",
  "place",
  "places",
  "tool",
  "tools",
  "service",
  "services",
  "system",
  "systems",
  "agent",
  "agents",
  "bot",
  "bots",
]);

function isAliasAffixToken(token: string): boolean {
  return ALIAS_AFFIX_TOKENS.has(token);
}
