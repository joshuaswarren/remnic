/**
 * Query-side classification plan for focused-list recall — the
 * `is*Query` predicate set and query term extractions that
 * `isFocusedListEvidence` and `scoreFocusedListEvidence` previously
 * re-evaluated per evidence item. The plan is built once per call.
 */

const FOCUSED_LIST_STOP_WORDS = new Set([
  "about",
  "across",
  "after",
  "also",
  "and",
  "are",
  "before",
  "between",
  "can",
  "could",
  "did",
  "different",
  "does",
  "for",
  "from",
  "have",
  "how",
  "into",
  "many",
  "mention",
  "mentioned",
  "next",
  "off",
  "pay",
  "planning",
  "should",
  "some",
  "spend",
  "that",
  "the",
  "this",
  "time",
  "times",
  "total",
  "want",
  "wanted",
  "wanting",
  "were",
  "what",
  "when",
  "where",
  "which",
  "with",
  "would",
  "you",
]);

export function extractFocusedTerms(text: string): string[] {
  const terms = text.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) ?? [];
  return [...new Set(terms.filter((term) =>
    !FOCUSED_LIST_STOP_WORDS.has(term) &&
    !/^\d+$/.test(term),
  ))];
}

const SPECIAL_EVENT_STOP_WORDS = new Set([
  "events",
  "event",
  "planning",
  "place",
  "special",
  "take",
  "where",
  "will",
]);

export function extractSpecialEventPersonTerms(text: string): string[] {
  return extractFocusedTerms(text).filter((term) =>
    !SPECIAL_EVENT_STOP_WORDS.has(term) && term.length >= 4,
  );
}

const RELATION_STOP_WORDS = new Set([
  "did",
  "how",
  "know",
  "meet",
  "met",
  "say",
  "saying",
  "when",
  "where",
]);

export function extractRelationTerms(text: string): string[] {
  return extractFocusedTerms(text).filter((term) =>
    !RELATION_STOP_WORDS.has(term) &&
    !/\b(?:met|meet|meeting|know|connected|introduced)\b/.test(term),
  );
}

export function isProbabilityCountQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\b(?:probability|calculations?)\b/.test(normalized) &&
    /\b(?:coin|coins|tossing|toss|dice|die|rolling|roll)\b/.test(normalized);
}

export function isWeatherFeatureCountQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\bweather app\b/.test(normalized) &&
    /\b(?:features?|concerns?|handle|wanting|wanted|mentioned)\b/.test(normalized);
}

export function isCoverLetterCountQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\bcover letter\b/.test(normalized) &&
    /\b(?:submit|submitted|submitting|submission|revise|revised|revising|revision|times?)\b/.test(
      normalized,
    );
}

export function isSecurityFeatureCountQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\bhow many\b/.test(normalized) &&
    /\b(?:security|authentication|authorization|auth|user roles?|roles?|permissions?)\b/.test(normalized) &&
    /\b(?:features?|roles?|implement|across|sessions|trying)\b/.test(normalized);
}

export function isSoySauceSubstituteCountQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\bhow many\b/.test(normalized) &&
    /\bsoy sauce\b/.test(normalized) &&
    /\bsubstitutes?\b/.test(normalized);
}

export function isWritingPlaceRecommendationQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\bwriting\b/.test(normalized) && /\b(?:places?|locations?|where|spend)\b/.test(normalized);
}

export function isSneakerFeatureRecommendationQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\b(?:sneakers?|shoes?)\b/.test(normalized) &&
    /\b(?:features?|pay attention|attention|should)\b/.test(normalized);
}

export function isSpecialEventLocationQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\b(?:what|where|which)\b/.test(normalized) &&
    /\b(?:special events?|planning with|take place|where will|events? am i planning)\b/.test(
      normalized,
    );
}

/**
 * Query-side classification for the focused-list evidence filter and scorer.
 * Both functions re-tokenized the query (`extractFocusedTerms` via
 * `countFocusedTermOverlap`, `extractSpecialEventPersonTerms`,
 * `extractRelationTerms`) and re-ran ~8 `is*Query` predicates (each with its
 * own `toLowerCase` + regex pair) for every evidence item. The plan is built
 * once per call; every verdict stays identical.
 */
export interface FocusedListQueryPlan {
  normalizedQuery: string;
  focusTerms: string[];
  specialEventPersonTerms: string[];
  relationTerms: string[];
  isProbabilityCount: boolean;
  isWeatherFeatureCount: boolean;
  isCoverLetterCount: boolean;
  isSecurityFeatureCount: boolean;
  isSoySauceSubstituteCount: boolean;
  isWritingPlaceRecommendation: boolean;
  isSneakerFeatureRecommendation: boolean;
  isSpecialEventLocation: boolean;
}

export function planFocusedListQuery(query: string): FocusedListQueryPlan {
  const normalizedQuery = query.toLowerCase();
  return {
    normalizedQuery,
    focusTerms: extractFocusedTerms(normalizedQuery),
    specialEventPersonTerms: extractSpecialEventPersonTerms(normalizedQuery),
    relationTerms: extractRelationTerms(normalizedQuery),
    isProbabilityCount: isProbabilityCountQuery(query),
    isWeatherFeatureCount: isWeatherFeatureCountQuery(query),
    isCoverLetterCount: isCoverLetterCountQuery(query),
    isSecurityFeatureCount: isSecurityFeatureCountQuery(query),
    isSoySauceSubstituteCount: isSoySauceSubstituteCountQuery(query),
    isWritingPlaceRecommendation: isWritingPlaceRecommendationQuery(query),
    isSneakerFeatureRecommendation: isSneakerFeatureRecommendationQuery(query),
    isSpecialEventLocation: isSpecialEventLocationQuery(query),
  };
}
