/**
 * Focused-list recall query-predicate benchmark — the per-item
 * `is*Query(query)` / `extractFocusedTerms`/`extractSpecialEventPersonTerms`/
 * `extractRelationTerms` re-evaluation in `focused-list-recall.ts`.
 *
 * `isFocusedListEvidence` and `scoreFocusedListEvidence` re-tokenized the
 * query up to three times and re-ran ~8 `is*Query` predicates (each with its
 * own `toLowerCase` + regex pair) for EVERY evidence item. The change builds
 * a `FocusedListQueryPlan` once per call and threads it through both
 * functions.
 *
 *   - `old`: verbatim copies of the pre-change functions + helpers below.
 *
 *   - `new`: the shipped plan + plan-threaded functions (names prefixed
 *     `new`; bodies identical to `src/focused-list-recall.ts`).
 *
 * Arms alternate per rep so drift lands on both sides evenly. Parity is
 * asserted: filter verdicts and scores must match per item.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-focused-list-plan.ts
 *        [--items=N] [--reps=N]
 */
import { performance } from "node:perf_hooks";
import process from "node:process";

interface Options {
  items: number;
  reps: number;
}

function parseArgs(): Options {
  const opts: Options = { items: 400, reps: 9 };
  for (const arg of process.argv.slice(2)) {
    const m = /^--(\w+)=(.+)$/.exec(arg);
    if (!m) continue;
    const key = m[1];
    if (key === "items" || key === "reps") opts[key] = Number(m[2]);
  }
  return opts;
}

interface EvidencePackItem { content: string; role: string; id?: string; sessionId?: string; turnIndex?: number; score?: number }
interface CountCandidate { label: string; key: string; turnIndex?: number }
type FocusedListIntent = "count" | "recommendation" | "relation";

// ---------- old arm (verbatim pre-change) ----------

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

function cleanFormulaPart(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/\s*->->.*$/g, "")
    .replace(/\s+and\s+how\b.*$/i, "")
    .replace(/\s+i want\b.*$/i, "")
    .replace(/\s+as this\b.*$/i, "")
    .trim();
}

function countFocusedTermOverlap(content: string, query: string): number {
  const terms = extractFocusedTerms(query);
  let overlap = 0;
  for (const term of terms) {
    if (content.includes(term)) overlap += 1;
  }
  return overlap;
}

function deriveProbabilityCountCandidates(
  items: readonly EvidencePackItem[],
): CountCandidate[] {
  const broadCandidates = new Map<string, CountCandidate>();
  const strictSimpleCandidates = new Map<string, CountCandidate>();
  for (const item of items) {
    if (item.role !== "user") continue;
    const content = item.content;
    const normalized = content.toLowerCase();
    if (!/\b(?:coin|coins|toss|tossing|dice|die|roll|rolling|heads)\b/.test(normalized)) {
      continue;
    }
    if (!hasConfirmIntent(normalized)) {
      continue;
    }

    const directBothHeads = content.match(
      /\bP\((both heads)\)\s+using the formula\s+([^,.;?\n]{1,100})/i,
    );
    if (directBothHeads?.[1] && directBothHeads[2]) {
      const formula = `P(${cleanFormulaPart(directBothHeads[1])}) = ${cleanFormulaPart(directBothHeads[2])}`;
      const key = normalizeProbabilityCandidateKey(formula);
      if (key && !broadCandidates.has(key)) {
        const candidate = {
          key,
          label: formula,
          turnIndex: item.turnIndex,
        };
        broadCandidates.set(key, candidate);
        strictSimpleCandidates.set(key, candidate);
      }
    }

    for (const formula of extractProbabilityFormulas(content)) {
      const key = normalizeProbabilityCandidateKey(formula);
      if (!key || broadCandidates.has(key)) continue;
      const candidate = {
        key,
        label: formula,
        turnIndex: item.turnIndex,
      };
      broadCandidates.set(key, candidate);
      if (isStrictSimpleCoinDiceConfirmation(formula, content)) {
        strictSimpleCandidates.set(key, candidate);
      }
    }
  }

  const candidates = strictSimpleCandidates.size > 0
    ? strictSimpleCandidates
    : broadCandidates;
  return [...candidates.values()].sort(sortCountCandidates);
}

function extractFocusedTerms(text: string): string[] {
  const terms = text.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) ?? [];
  return [...new Set(terms.filter((term) =>
    !FOCUSED_LIST_STOP_WORDS.has(term) &&
    !/^\d+$/.test(term),
  ))];
}

function extractProbabilityFormulas(content: string): string[] {
  const formulas = new Map<string, string>();

  for (const match of content.matchAll(/\bP\s*\(([^)]{1,100})\)\s*(?:=|≈|≠)\s*([^,.;\n?]{1,120})/gi)) {
    const event = cleanFormulaPart(match[1] ?? "");
    const value = cleanFormulaPart(match[2] ?? "");
    if (!event || !value) continue;
    const formula = `P(${event}) = ${value}`;
    formulas.set(normalizeProbabilityCandidateKey(formula), formula);
  }

  for (const match of content.matchAll(/\bprobability of ([^,.;?\n]{4,100})\s+(?:is|would be|=)\s+([^,.;?\n]{1,80})/gi)) {
    const event = cleanFormulaPart(match[1] ?? "");
    const value = cleanFormulaPart(match[2] ?? "");
    if (!event || !value) continue;
    const formula = `probability of ${event} = ${value}`;
    formulas.set(normalizeProbabilityCandidateKey(formula), formula);
  }

  for (const match of content.matchAll(/\bP\(([^)]{1,100})\)\s+using the formula\s+([^,.;?\n]{1,100})/gi)) {
    const event = cleanFormulaPart(match[1] ?? "");
    const value = cleanFormulaPart(match[2] ?? "");
    if (!event || !value) continue;
    const formula = `P(${event}) = ${value}`;
    formulas.set(normalizeProbabilityCandidateKey(formula), formula);
  }

  return [...formulas.values()];
}

function extractRelationTerms(text: string): string[] {
  return extractFocusedTerms(text).filter((term) =>
    !RELATION_STOP_WORDS.has(term) &&
    !/\b(?:met|meet|meeting|know|connected|introduced)\b/.test(term),
  );
}

function extractSpecialEventPersonTerms(text: string): string[] {
  return extractFocusedTerms(text).filter((term) =>
    !SPECIAL_EVENT_STOP_WORDS.has(term) && term.length >= 4,
  );
}

function hasConfirmIntent(content: string): boolean {
  return /\b(?:confirm|verify|check|get it right|is correct|doing it right|make sure i (?:get|got|am getting|understood) it right|make sure i'm doing it right)\b/.test(
    content,
  );
}

function hasStrictSimpleProbabilityCandidate(
  items: readonly EvidencePackItem[],
): boolean {
  return deriveProbabilityCountCandidates(items).some((candidate) =>
    isStrictSimpleProbabilityLabel(candidate.label),
  );
}

function isCoverLetterCountQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\bcover letter\b/.test(normalized) &&
    /\b(?:submit|submitted|submitting|submission|revise|revised|revising|revision|times?)\b/.test(
      normalized,
    );
}

function isProbabilityCountQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\b(?:probability|calculations?)\b/.test(normalized) &&
    /\b(?:coin|coins|tossing|toss|dice|die|rolling|roll)\b/.test(normalized);
}

function isSecurityFeatureCountQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\bhow many\b/.test(normalized) &&
    /\b(?:security|authentication|authorization|auth|user roles?|roles?|permissions?)\b/.test(normalized) &&
    /\b(?:features?|roles?|implement|across|sessions|trying)\b/.test(normalized);
}

function isSneakerFeatureRecommendationQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\b(?:sneakers?|shoes?)\b/.test(normalized) &&
    /\b(?:features?|pay attention|attention|should)\b/.test(normalized);
}

function isSoySauceSubstituteCountQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\bhow many\b/.test(normalized) &&
    /\bsoy sauce\b/.test(normalized) &&
    /\bsubstitutes?\b/.test(normalized);
}

function isSoySauceSubstituteEvidenceText(content: string): boolean {
  return /\bsoy sauce\b/.test(content) &&
    /\b(?:coconut aminos|liquid aminos)\b/.test(content) &&
    /\b(?:substitute|replace|replaced|instead of|remov(?:e|ed|ing)|buy|buying|bought|use|using)\b/.test(
      content,
    );
}

function isSpecialEventLocationQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\b(?:what|where|which)\b/.test(normalized) &&
    /\b(?:special events?|planning with|take place|where will|events? am i planning)\b/.test(
      normalized,
    );
}

function isStrictSimpleCoinDiceConfirmation(
  formula: string,
  content: string,
): boolean {
  const normalizedFormula = formula.toLowerCase();
  const normalizedContent = content.toLowerCase();
  if (!hasConfirmIntent(normalizedContent)) {
    return false;
  }
  if (
    !/\b(?:heads|coin|coins|toss|tosses|rolling|roll|die|dice)\b/.test(
      `${normalizedFormula} ${normalizedContent}`,
    )
  ) {
    return false;
  }
  if (!/=\s*(?:[^.;]*\d+\s*\/\s*\d+|0\b|[^.;]*\d+(?:\.\d+)?%)/.test(normalizedFormula)) {
    return false;
  }
  if (/\b(?:first die|second die|two dice|sum of|deck|card|ace|king|queen|heart|birthday|conditional|dependent)\b/.test(normalizedFormula)) {
    return false;
  }
  if (/^p\(\s*a\b/.test(normalizedFormula)) {
    return false;
  }
  if (/\bnumber of problems\b/.test(normalizedContent)) {
    return false;
  }
  return true;
}

function isStrictSimpleProbabilityLabel(label: string): boolean {
  const normalizedFormula = label.toLowerCase();
  return /\b(?:heads|coin|coins|toss|tosses|rolling|roll|die|dice)\b/.test(
    normalizedFormula,
  ) &&
    /=\s*(?:[^.;]*\d+\s*\/\s*\d+|0\b|[^.;]*\d+(?:\.\d+)?%)/.test(
      normalizedFormula,
    ) &&
    !/\b(?:first die|second die|two dice|sum of|deck|card|ace|king|queen|heart|birthday|conditional|dependent)\b/.test(
      normalizedFormula,
    ) &&
    !/^p\(\s*a\b/.test(normalizedFormula);
}

function isWeatherFeatureCountQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\bweather app\b/.test(normalized) &&
    /\b(?:features?|concerns?|handle|wanting|wanted|mentioned)\b/.test(normalized);
}

function isWritingPlaceRecommendationQuery(query: string): boolean {
  const normalized = query.toLowerCase();
  return /\bwriting\b/.test(normalized) && /\b(?:places?|locations?|where|spend)\b/.test(normalized);
}

function normalizeCountCandidateKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[“”]/g, "\"")
    .replace(/[’]/g, "'")
    .replace(/\bthe\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeProbabilityCandidateKey(value: string): string {
  return normalizeCountCandidateKey(value)
    .replace(/\s+(?:so|because|as)\b.*$/g, "")
    .replace(/\s+one more time\b.*$/g, "")
    .replace(/\s+is correct\b.*$/g, "")
    .replace(/\s+correct\b.*$/g, "")
    .trim();
}

function isFocusedListEvidence(
  candidate: EvidencePackItem,
  query: string,
  intent: FocusedListIntent,
): boolean {
  const content = candidate.content.toLowerCase();
  const normalizedQuery = query.toLowerCase();
  const overlap = countFocusedTermOverlap(content, normalizedQuery);

  if (intent === "count") {
    if (candidate.role !== "user") {
      return false;
    }
    if (isProbabilityCountQuery(query)) {
      const hasProbabilityCue =
        /\b(?:probability|calculation|calculate|formula|ratio)\b/.test(content) ||
        extractProbabilityFormulas(candidate.content).length > 0;
      if (
        hasStrictSimpleProbabilityCandidate([candidate]) === false &&
        /\b(?:first die|second die|two dice|sum of|deck|card|ace|king|queen|heart|birthday|conditional|dependent|mutually exclusive)\b/.test(
          content,
        )
      ) {
        return false;
      }
      return hasProbabilityCue &&
        /\b(?:coin|coins|toss|tossing|dice|die|roll|rolling|heads)\b/.test(content) &&
        hasConfirmIntent(content);
    }
    if (isWeatherFeatureCountQuery(query)) {
      return (
        /\bweather app\b/.test(content) ||
        /\b(?:openweather|api response caching|localstorage|github pages|autocomplete|api error|error messages?|invalid city)\b/.test(
          content,
        )
      ) &&
        /\b(?:want|wanted|trying|working|handle|implement|add|concern|feature|error|deploy|cache|caching|autocomplete)\b/.test(
          content,
        );
    }
    if (isCoverLetterCountQuery(query)) {
      return /\bcover letter\b/.test(content) &&
        /\b(?:submit|submitted|submitting|submission|revise|revised|revising|revision|draft|feedback|interview)\b/.test(
          content,
        );
    }
    if (isSecurityFeatureCountQuery(query)) {
      return /\b(?:password hash(?:ing)?|hash(?:ed|ing)? passwords?|generate_password_hash|check_password_hash|role-based access control|role based access control|rbac|admin|user roles?|permissions?|account lockout|lock(?:ed)? out|failed login attempts?)\b/.test(
        content,
      ) &&
        /\b(?:security|auth(?:entication|orization)?|login|roles?|permissions?|password|lockout|failed)\b/.test(
          content,
        );
    }
    if (isSoySauceSubstituteCountQuery(query)) {
      return isSoySauceSubstituteEvidenceText(content);
    }
    return overlap >= 2 &&
      /\b(?:confirm|verify|check|count|mention|mentioned|try|tried|want|wanted)\b/.test(
        content,
      );
  }

  if (intent === "recommendation") {
    if (isWritingPlaceRecommendationQuery(query)) {
      return /\b(?:writing|write|personal statement|library|cafe|coffee|quiet|focus|productive|productivity|morning|place|location)\b/.test(
        content,
      );
    }
    if (isSneakerFeatureRecommendationQuery(query)) {
      return /\b(?:sneaker|shoe|nike|comfort|support|cushion|breathability|fit|break-in|injury|arch|festival|wear)\b/.test(
        content,
      );
    }
    return overlap >= 2 &&
      /\b(?:recommend|suggest|should|prefer|preference|advice|consider|option|places?|features?)\b/.test(
        content,
      );
  }

  if (intent === "relation") {
    if (isSpecialEventLocationQuery(query)) {
      const personTerms = extractSpecialEventPersonTerms(normalizedQuery);
      const hasPersonTerm = personTerms.length === 0 ||
        personTerms.some((term) => content.includes(term));
      return hasPersonTerm &&
        /\b(?:planning|planned|upcoming|special|event|weekend getaway|anniversary dinner|dinner|resort|restaurant)\b/.test(
          content,
        ) &&
        /\b(?:at|to|in|resort|restaurant|venue|where|location|place)\b/.test(
          content,
        );
    }
    const relationTerms = extractRelationTerms(normalizedQuery);
    const hasRelationTerm = relationTerms.some((term) => content.includes(term));
    return hasRelationTerm &&
      /\b(?:met|meet|meeting|introduced|connected|worked with|recommended|referred)\b/.test(content) &&
      /\b(?:where|location|place|at|in|on set|studio|hotel|conference|library|cafe|workshop|office|school|university)\b/.test(
        content,
      );
  }

  return false;
}

function scoreFocusedListEvidence(
  item: EvidencePackItem,
  query: string,
  intent: FocusedListIntent,
): number {
  const content = item.content.toLowerCase();
  let score = 0;

  if (item.role === "user") score += intent === "count" ? 12 : 5;
  if (item.role === "assistant") score += intent === "recommendation" ? 10 : 2;
  score += countFocusedTermOverlap(content, query.toLowerCase()) * 2;

  if (intent === "count") {
    if (hasConfirmIntent(content)) score += 8;
    if (extractProbabilityFormulas(item.content).length > 0) score += 10;
    if (isWeatherFeatureCountQuery(query) && /\bweather app\b/.test(content)) score += 8;
    if (isCoverLetterCountQuery(query) && /\bcover letter\b/.test(content)) score += 8;
    if (isSecurityFeatureCountQuery(query) && /\b(?:password|role|rbac|permissions?|lockout|failed login)\b/.test(content)) {
      score += 10;
    }
    if (isSoySauceSubstituteCountQuery(query) && isSoySauceSubstituteEvidenceText(content)) {
      score += 12;
    }
  } else {
    if (/\b(?:recommend|suggest|should|consider|places?|features?|tips?)\b/.test(content)) {
      score += 7;
    }
    if (isWritingPlaceRecommendationQuery(query) && /\b(?:library|cafe|coffee|quiet|morning|productive)\b/.test(content)) {
      score += 10;
    }
    if (isSneakerFeatureRecommendationQuery(query) && /\b(?:comfort|support|cushion|breathability|fit|break-in|injury|arch)\b/.test(content)) {
      score += 10;
    }
  }

  if (intent === "relation") {
    if (/\b(?:met|meet|meeting|introduced|connected|worked with|recommended|referred)\b/.test(content)) {
      score += 14;
    }
    if (/\b(?:where|location|place|at|in|on set|studio|hotel|conference|library|cafe|workshop|office|school|university)\b/.test(content)) {
      score += 10;
    }
    if (isSpecialEventLocationQuery(query) && /\b(?:weekend getaway|anniversary dinner|resort|restaurant|venue)\b/.test(content)) {
      score += 16;
      if (item.role === "user") score += 14;
      score += extractSpecialEventPersonTerms(query.toLowerCase()).filter((term) =>
        content.includes(term)
      ).length * 8;
    }
    score += extractRelationTerms(query.toLowerCase()).filter((term) =>
      content.includes(term)
    ).length * 6;
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  if (typeof item.score === "number" && Number.isFinite(item.score)) {
    score += Math.min(5, Math.max(0, item.score / 20));
  }
  return score;
}

function sortCountCandidates(left: CountCandidate, right: CountCandidate): number {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  const leftTurn = typeof left.turnIndex === "number" ? left.turnIndex : Number.MAX_SAFE_INTEGER;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  const rightTurn = typeof right.turnIndex === "number" ? right.turnIndex : Number.MAX_SAFE_INTEGER;
  if (leftTurn !== rightTurn) return leftTurn - rightTurn;
  return left.label.localeCompare(right.label);
}

// ---------- new arm (shipped code, names prefixed) ----------

/**
 * Query-side classification for the focused-list evidence filter and scorer.
 * Both functions re-tokenized the query (`extractFocusedTerms` via
 * `countFocusedTermOverlap`, `extractSpecialEventPersonTerms`,
 * `extractRelationTerms`) and re-ran ~8 `is*Query` predicates (each with its
 * own `toLowerCase` + regex pair) for every evidence item. The plan is built
 * once per call; every verdict stays identical.
 */
interface FocusedListQueryPlan {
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

function newPlanFocusedListQuery(query: string): FocusedListQueryPlan {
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

function countFocusedTermsOverlap(content: string, terms: readonly string[]): number {
  let overlap = 0;
  for (const term of terms) {
    if (content.includes(term)) overlap += 1;
  }
  return overlap;
}

function newIsFocusedListEvidence(
  candidate: EvidencePackItem,
  plan: FocusedListQueryPlan,
  intent: FocusedListIntent,
): boolean {
  const content = candidate.content.toLowerCase();
  const normalizedQuery = plan.normalizedQuery;
  const overlap = countFocusedTermsOverlap(content, plan.focusTerms);

  if (intent === "count") {
    if (candidate.role !== "user") {
      return false;
    }
    if (plan.isProbabilityCount) {
      const hasProbabilityCue =
        /\b(?:probability|calculation|calculate|formula|ratio)\b/.test(content) ||
        extractProbabilityFormulas(candidate.content).length > 0;
      if (
        hasStrictSimpleProbabilityCandidate([candidate]) === false &&
        /\b(?:first die|second die|two dice|sum of|deck|card|ace|king|queen|heart|birthday|conditional|dependent|mutually exclusive)\b/.test(
          content,
        )
      ) {
        return false;
      }
      return hasProbabilityCue &&
        /\b(?:coin|coins|toss|tossing|dice|die|roll|rolling|heads)\b/.test(content) &&
        hasConfirmIntent(content);
    }
    if (plan.isWeatherFeatureCount) {
      return (
        /\bweather app\b/.test(content) ||
        /\b(?:openweather|api response caching|localstorage|github pages|autocomplete|api error|error messages?|invalid city)\b/.test(
          content,
        )
      ) &&
        /\b(?:want|wanted|trying|working|handle|implement|add|concern|feature|error|deploy|cache|caching|autocomplete)\b/.test(
          content,
        );
    }
    if (plan.isCoverLetterCount) {
      return /\bcover letter\b/.test(content) &&
        /\b(?:submit|submitted|submitting|submission|revise|revised|revising|revision|draft|feedback|interview)\b/.test(
          content,
        );
    }
    if (plan.isSecurityFeatureCount) {
      return /\b(?:password hash(?:ing)?|hash(?:ed|ing)? passwords?|generate_password_hash|check_password_hash|role-based access control|role based access control|rbac|admin|user roles?|permissions?|account lockout|lock(?:ed)? out|failed login attempts?)\b/.test(
        content,
      ) &&
        /\b(?:security|auth(?:entication|orization)?|login|roles?|permissions?|password|lockout|failed)\b/.test(
          content,
        );
    }
    if (plan.isSoySauceSubstituteCount) {
      return isSoySauceSubstituteEvidenceText(content);
    }
    return overlap >= 2 &&
      /\b(?:confirm|verify|check|count|mention|mentioned|try|tried|want|wanted)\b/.test(
        content,
      );
  }

  if (intent === "recommendation") {
    if (plan.isWritingPlaceRecommendation) {
      return /\b(?:writing|write|personal statement|library|cafe|coffee|quiet|focus|productive|productivity|morning|place|location)\b/.test(
        content,
      );
    }
    if (plan.isSneakerFeatureRecommendation) {
      return /\b(?:sneaker|shoe|nike|comfort|support|cushion|breathability|fit|break-in|injury|arch|festival|wear)\b/.test(
        content,
      );
    }
    return overlap >= 2 &&
      /\b(?:recommend|suggest|should|prefer|preference|advice|consider|option|places?|features?)\b/.test(
        content,
      );
  }

  if (intent === "relation") {
    if (plan.isSpecialEventLocation) {
      const personTerms = plan.specialEventPersonTerms;
      const hasPersonTerm = personTerms.length === 0 ||
        personTerms.some((term) => content.includes(term));
      return hasPersonTerm &&
        /\b(?:planning|planned|upcoming|special|event|weekend getaway|anniversary dinner|dinner|resort|restaurant)\b/.test(
          content,
        ) &&
        /\b(?:at|to|in|resort|restaurant|venue|where|location|place)\b/.test(
          content,
        );
    }
    const relationTerms = plan.relationTerms;
    const hasRelationTerm = relationTerms.some((term) => content.includes(term));
    return hasRelationTerm &&
      /\b(?:met|meet|meeting|introduced|connected|worked with|recommended|referred)\b/.test(content) &&
      /\b(?:where|location|place|at|in|on set|studio|hotel|conference|library|cafe|workshop|office|school|university)\b/.test(
        content,
      );
  }

  return false;
}

function newScoreFocusedListEvidence(
  item: EvidencePackItem,
  plan: FocusedListQueryPlan,
  intent: FocusedListIntent,
): number {
  const content = item.content.toLowerCase();
  let score = 0;

  if (item.role === "user") score += intent === "count" ? 12 : 5;
  if (item.role === "assistant") score += intent === "recommendation" ? 10 : 2;
  score += countFocusedTermsOverlap(content, plan.focusTerms) * 2;

  if (intent === "count") {
    if (hasConfirmIntent(content)) score += 8;
    if (extractProbabilityFormulas(item.content).length > 0) score += 10;
    if (plan.isWeatherFeatureCount && /\bweather app\b/.test(content)) score += 8;
    if (plan.isCoverLetterCount && /\bcover letter\b/.test(content)) score += 8;
    if (plan.isSecurityFeatureCount && /\b(?:password|role|rbac|permissions?|lockout|failed login)\b/.test(content)) {
      score += 10;
    }
    if (plan.isSoySauceSubstituteCount && isSoySauceSubstituteEvidenceText(content)) {
      score += 12;
    }
  } else {
    if (/\b(?:recommend|suggest|should|consider|places?|features?|tips?)\b/.test(content)) {
      score += 7;
    }
    if (plan.isWritingPlaceRecommendation && /\b(?:library|cafe|coffee|quiet|morning|productive)\b/.test(content)) {
      score += 10;
    }
    if (plan.isSneakerFeatureRecommendation && /\b(?:comfort|support|cushion|breathability|fit|break-in|injury|arch)\b/.test(content)) {
      score += 10;
    }
  }

  if (intent === "relation") {
    if (/\b(?:met|meet|meeting|introduced|connected|worked with|recommended|referred)\b/.test(content)) {
      score += 14;
    }
    if (/\b(?:where|location|place|at|in|on set|studio|hotel|conference|library|cafe|workshop|office|school|university)\b/.test(content)) {
      score += 10;
    }
    if (plan.isSpecialEventLocation && /\b(?:weekend getaway|anniversary dinner|resort|restaurant|venue)\b/.test(content)) {
      score += 16;
      if (item.role === "user") score += 14;
      score += plan.specialEventPersonTerms.filter((term) =>
        content.includes(term)
      ).length * 8;
    }
    score += plan.relationTerms.filter((term) =>
      content.includes(term)
    ).length * 6;
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  if (typeof item.score === "number" && Number.isFinite(item.score)) {
    score += Math.min(5, Math.max(0, item.score / 20));
  }
  return score;
}

// ---------- driver ----------

const CASES: Array<{ query: string; intent: FocusedListIntent }> = [
  { query: "how many coin toss probability calculations did I confirm", intent: "count" },
  { query: "how many weather app features did I mention wanting", intent: "count" },
  { query: "where should I go to write my personal statement", intent: "recommendation" },
  { query: "what sneaker features should I pay attention to", intent: "recommendation" },
  { query: "where will the special events I am planning take place", intent: "relation" },
];

const CONTENT_SNIPPETS = [
  "I calculated the probability of two dice summing to seven and confirmed the ratio.",
  "The weather app needs autocomplete, error handling, and api response caching added.",
  "I went to the quiet library cafe in the morning to write my personal statement.",
  "Sneaker cushioning and arch support matter most for festival wear comfort.",
  "We are planning the anniversary dinner at the resort restaurant this weekend.",
  "Cover letter draft submitted for feedback before the interview next Tuesday.",
  "Security roles use password hashing, rbac permissions, and account lockout.",
  "I replaced the soy sauce with coconut aminos as a substitute in the stir fry.",
  "Please confirm the coin toss calculation is correct before we proceed.",
  "The venue location for the special event planning is still undecided.",
];

function makeItems(count: number): EvidencePackItem[] {
  const items: EvidencePackItem[] = [];
  for (let i = 0; i < count; i++) {
    items.push({
      content: `${CONTENT_SNIPPETS[i % CONTENT_SNIPPETS.length]} (note ${i})`,
      role: i % 3 === 0 ? "user" : "assistant",
      score: (i % 10) / 10,
    });
  }
  return items;
}

function runOld(
  items: EvidencePackItem[], query: string, intent: FocusedListIntent,
): [boolean[], number[]] {
  const verdicts: boolean[] = [];
  const scores: number[] = [];
  for (const item of items) {
    verdicts.push(isFocusedListEvidence(item, query, intent));
    scores.push(scoreFocusedListEvidence(item, query, intent));
  }
  return [verdicts, scores];
}

function runNew(
  items: EvidencePackItem[], query: string, intent: FocusedListIntent,
): [boolean[], number[]] {
  const plan = newPlanFocusedListQuery(query);
  const verdicts: boolean[] = [];
  const scores: number[] = [];
  for (const item of items) {
    verdicts.push(newIsFocusedListEvidence(item, plan, intent));
    scores.push(newScoreFocusedListEvidence(item, plan, intent));
  }
  return [verdicts, scores];
}

function main(): void {
  const opts = parseArgs();
  const items = makeItems(opts.items);

  let oldTotal = 0;
  let newTotal = 0;
  for (let rep = 0; rep < opts.reps; rep++) {
    const c = CASES[rep % CASES.length];
    if (rep % 2 === 0) {
      let t0 = performance.now();
      const [ov, os] = runOld(items, c.query, c.intent);
      oldTotal += performance.now() - t0;
      t0 = performance.now();
      const [nv, ns] = runNew(items, c.query, c.intent);
      newTotal += performance.now() - t0;
      assertParity(ov, os, nv, ns, rep);
    } else {
      let t0 = performance.now();
      const [nv, ns] = runNew(items, c.query, c.intent);
      newTotal += performance.now() - t0;
      t0 = performance.now();
      const [ov, os] = runOld(items, c.query, c.intent);
      oldTotal += performance.now() - t0;
      assertParity(ov, os, nv, ns, rep);
    }
  }
  console.log(`items=${opts.items} reps=${opts.reps}`);
  console.log(`old: ${(oldTotal / opts.reps).toFixed(2)}ms/rep`);
  console.log(`new: ${(newTotal / opts.reps).toFixed(2)}ms/rep`);
  console.log(`speedup: ${(oldTotal / newTotal).toFixed(2)}x`);
}

function assertParity(
  ov: boolean[], os: number[], nv: boolean[], ns: number[], rep: number,
): void {
  if (ov.length !== nv.length || os.length !== ns.length) {
    console.error(`PARITY FAIL rep ${rep}: length mismatch`);
    process.exit(1);
  }
  for (let i = 0; i < ov.length; i++) {
    if (ov[i] !== nv[i] || os[i] !== ns[i]) {
      console.error(`PARITY FAIL rep ${rep} item ${i}: old=${ov[i]},${os[i]} new=${nv[i]},${ns[i]}`);
      process.exit(1);
    }
  }
}

main();
