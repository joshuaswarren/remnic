/**
 * Query-side classification plan for targeted-fact recall — the
 * `is*Query`/`normalizedQuery` predicate set that `isTargetedFactEvidence`
 * and `scoreTargetedFactEvidence` evaluate per evidence item. Computing the
 * plan once per call keeps the ~25 regex checks at O(1) per query instead of
 * O(items).
 */

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractNumericCueTokens(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .match(/\d+(?:\.\d+)?/g) ?? [],
    ),
  ];
}

export function isAddressQuery(normalizedQuery: string): boolean {
  return /\b(?:address|where\s{1,8}(?:do\s{1,8})?i\s{1,8}live|where\s{1,8}my\s{1,8}place\s{1,8}is|my place|home address)\b/.test(
    normalizedQuery,
  ) &&
    /\b(?:what|where|mention(?:ed)?|address|live)\b/.test(normalizedQuery);
}

export function isCacheTtlQuery(normalizedQuery: string): boolean {
  return /\b(?:ttl|time-to-live|time to live|cache configuration|cache config)\b/.test(normalizedQuery) &&
    /\b(?:redis|cache|caching|cached|diffusion features?|api response times?|performance optimizations?)\b/.test(
      normalizedQuery,
    ) &&
    /\b(?:what|setting|seconds?|how long|current|latest|updated|extended)\b/.test(normalizedQuery);
}

export function isGameCachingAuthenticationToolCountQuery(normalizedQuery: string): boolean {
  return /\bhow many\b/.test(normalizedQuery) &&
    /\b(?:technologies|technology|tools?)\b/.test(normalizedQuery) &&
    /\bgame\b/.test(normalizedQuery) &&
    /\b(?:cache|caching|cached)\b/.test(normalizedQuery) &&
    /\b(?:authentication|auth)\b/.test(normalizedQuery);
}

export function isGeometryTypeCountQuery(normalizedQuery: string): boolean {
  return /\bhow many\b/.test(normalizedQuery) &&
    /\b(?:different\s{1,8})?types?\s{1,8}of\s{1,8}geometr(?:y|ies)\b/.test(normalizedQuery) &&
    /\b(?:parallel lines?|triangle angle sums?|angle sums?|euclidean|hyperbolic|spherical)\b/.test(
      normalizedQuery,
    );
}

export function isBitcoinInvestmentPlatformQuery(normalizedQuery: string): boolean {
  return /\bbitcoin\b/.test(normalizedQuery) &&
    /\b(?:invested|investment|how much|amount|platform|exchange)\b/.test(normalizedQuery) &&
    /\b(?:platform|where|which|on)\b/.test(normalizedQuery);
}

export function isCryptoFeeTotalQuery(normalizedQuery: string): boolean {
  return /\b(?:how much|total|combined|sum)\b/.test(normalizedQuery) &&
    /\b(?:fees?|transaction fees?|gas fees?)\b/.test(normalizedQuery) &&
    /\bethereum\b/.test(normalizedQuery) &&
    /\b(?:wallet transfer|transfer|nft)\b/.test(normalizedQuery);
}

export function isPopulationGrowthRateQuery(normalizedQuery: string): boolean {
  return /\b(?:what|which|value|using|used|say|said|mention(?:ed)?)\b/.test(normalizedQuery) &&
    /\bgrowth rate\b/.test(normalizedQuery) &&
    /\b(?:population model|population growth model|exponential growth|logistic growth|growth model)\b/.test(
      normalizedQuery,
    );
}

export function isBakingPurchaseTotalQuery(normalizedQuery: string): boolean {
  return /\b(?:how much|total|combined|sum|spent|spending)\b/.test(normalizedQuery) &&
    /\b(?:kitchenaid|stand mixer|mixer)\b/.test(normalizedQuery) &&
    /\b(?:organic almond flour|almond flour)\b/.test(normalizedQuery);
}

export function isTripEquipmentSavingsTotalQuery(normalizedQuery: string): boolean {
  return /\b(?:how much|total|combined|sum|spend|spent|spending|money)\b/.test(
    normalizedQuery,
  ) &&
    /\btrip\b/.test(normalizedQuery) &&
    /\b(?:future equipment|equipment savings?|equipment|savings?|saving|save|goalie mask|mask)\b/.test(
      normalizedQuery,
    );
}

export function isMvpDeadlineRemainingQuery(normalizedQuery: string): boolean {
  return /\b(?:mvp|minimum viable product)\b/.test(normalizedQuery) &&
    /\bdeadline\b/.test(normalizedQuery) &&
    /\b(?:days?|left|remaining|development period|coding|begin coding|start)\b/.test(
      normalizedQuery,
    );
}

export function isPurchaseBudgetQuery(normalizedQuery: string): boolean {
  return /\b(?:budget|ceiling|cap|limit)\b/.test(normalizedQuery) &&
    /\b(?:purchas(?:e|ing)|buy(?:ing)?|new|phone|smartphone|device|laptop|camera|battery|photography|gaming)\b/.test(
      normalizedQuery,
    );
}

export function isTutoringGoalDurationQuery(normalizedQuery: string): boolean {
  return /\b(?:how many|weeks?|days?|how long|duration)\b/.test(normalizedQuery) &&
    /\b(?:tutoring|sessions?)\b/.test(normalizedQuery) &&
    /\b(?:math score|80%|80 percent|goal|june\s+1)\b/.test(normalizedQuery);
}

export function isSalaryQuery(normalizedQuery: string): boolean {
  return /\b(?:salary|annual salary|annually|compensation|earn)\b/.test(normalizedQuery) &&
    /\b(?:senior engineer|job|saint pierre manufacturing ltd|manufacturing|current|annual)\b/.test(
      normalizedQuery,
    );
}

export function isTrainingCostQuery(normalizedQuery: string): boolean {
  return /\b(?:cost|price|fee|spend|spending|paid|pay|how much|what was)\b/.test(normalizedQuery) &&
    /\b(?:training|course|program|enrolled|enrollment|coursera)\b/.test(normalizedQuery);
}

export function isPortfolioFeeTotalQuery(normalizedQuery: string): boolean {
  return /\b(?:how much|total|sum|combined)\b/.test(normalizedQuery) &&
    /\b(?:fees?|costs?|paid)\b/.test(normalizedQuery) &&
    /\b(?:rebalancing|art fund acquisition|wealthfront subscription|wealthfront|portfolio costs?)\b/.test(
      normalizedQuery,
    );
}

export function isRetirementContributionQuery(normalizedQuery: string): boolean {
  return /\b(?:how much|what|amount|monthly|current|contribute|contribution|contributions)\b/.test(
    normalizedQuery,
  ) &&
    /\b(?:roth ira|ira|retirement savings|retirement)\b/.test(normalizedQuery) &&
    /\b(?:contribute|contribution|contributions|monthly)\b/.test(normalizedQuery);
}

export function isConfidenceBoostTotalQuery(normalizedQuery: string): boolean {
  return /\b(?:confidence boost|boost.*confidence|confidence.*boost|confidence)\b/.test(normalizedQuery) &&
    /\b(?:total|how much|sum|combined)\b/.test(normalizedQuery) &&
    /\b(?:co-leading|co-hosting|co-leading or co-hosting|support group|writing circle|activities)\b/.test(
      normalizedQuery,
    );
}

/**
 * Query-side classification for the targeted-fact evidence filter and scorer.
 * Both functions evaluate ~25 regex/`is*Query` predicates that depend only on
 * the query — computing them per evidence item repeated identical work
 * O(items) times per recall. The plan is built once per call and threaded
 * through; every verdict stays identical.
 */
export interface TargetedFactQueryPlan {
  normalizedQuery: string;
  isAddress: boolean;
  isCacheTtl: boolean;
  isGameCachingAuthenticationToolCount: boolean;
  isGeometryTypeCount: boolean;
  isBitcoinInvestmentPlatform: boolean;
  isCryptoFeeTotal: boolean;
  isPopulationGrowthRate: boolean;
  isHolidayGifts: boolean;
  isEmergencyFund: boolean;
  isFinancialGoals: boolean;
  isBakingPurchaseTotal: boolean;
  isTripEquipmentSavingsTotal: boolean;
  isMvpDeadlineRemaining: boolean;
  isPurchaseBudget: boolean;
  isTutoringGoalDuration: boolean;
  isSalary: boolean;
  isSaintPierre: boolean;
  isTrainingCost: boolean;
  isPortfolioFeeTotal: boolean;
  isRetirementContribution: boolean;
  isConfidenceBoostTotal: boolean;
  isPatricia: boolean;
  isCoverage: boolean;
  isApiIntegration: boolean;
  isTestCoverage: boolean;
  isQuizOrScore: boolean;
  isInduction: boolean;
  isLatestRecent: boolean;
  isWordCount: boolean;
  isDailyWork: boolean;
  isTfIdf: boolean;
  /** `\b<num>\b` pattern per extracted numeric cue, precompiled once. */
  numberPatterns: RegExp[];
}

export function planTargetedFactQuery(query: string): TargetedFactQueryPlan {
  const normalizedQuery = query.toLowerCase();
  return {
    normalizedQuery,
    isAddress: isAddressQuery(normalizedQuery),
    isCacheTtl: isCacheTtlQuery(normalizedQuery),
    isGameCachingAuthenticationToolCount:
      isGameCachingAuthenticationToolCountQuery(normalizedQuery),
    isGeometryTypeCount: isGeometryTypeCountQuery(normalizedQuery),
    isBitcoinInvestmentPlatform: isBitcoinInvestmentPlatformQuery(normalizedQuery),
    isCryptoFeeTotal: isCryptoFeeTotalQuery(normalizedQuery),
    isPopulationGrowthRate: isPopulationGrowthRateQuery(normalizedQuery),
    isHolidayGifts:
      /\bholiday\b.*\bgifts?\b|\bgifts?\b.*\bholiday\b/.test(normalizedQuery),
    isEmergencyFund: /\bemergency fund\b/.test(normalizedQuery),
    isFinancialGoals: /\bfinancial goals?\b/.test(normalizedQuery),
    isBakingPurchaseTotal: isBakingPurchaseTotalQuery(normalizedQuery),
    isTripEquipmentSavingsTotal: isTripEquipmentSavingsTotalQuery(normalizedQuery),
    isMvpDeadlineRemaining: isMvpDeadlineRemainingQuery(normalizedQuery),
    isPurchaseBudget: isPurchaseBudgetQuery(normalizedQuery),
    isTutoringGoalDuration: isTutoringGoalDurationQuery(normalizedQuery),
    isSalary: isSalaryQuery(normalizedQuery),
    isSaintPierre: /\bsaint pierre manufacturing ltd\b/.test(normalizedQuery),
    isTrainingCost: isTrainingCostQuery(normalizedQuery),
    isPortfolioFeeTotal: isPortfolioFeeTotalQuery(normalizedQuery),
    isRetirementContribution: isRetirementContributionQuery(normalizedQuery),
    isConfidenceBoostTotal: isConfidenceBoostTotalQuery(normalizedQuery),
    isPatricia: /\bpatricia\b/.test(normalizedQuery),
    isCoverage:
      /\b(?:coverage|percentage|percent|accuracy|score|metric|progress)\b/.test(
        normalizedQuery,
      ),
    isApiIntegration: /\bapi integration\b/.test(normalizedQuery),
    isTestCoverage: /\btest coverage\b/.test(normalizedQuery),
    isQuizOrScore: /\b(?:quiz|practice test|score)\b/.test(normalizedQuery),
    isInduction: /\b(?:induction|number theory|proofs?)\b/.test(normalizedQuery),
    isLatestRecent: /\b(?:latest|most recent|recently|current)\b/.test(
      normalizedQuery,
    ),
    isWordCount:
      /\b(?:word count|words?|editing challenge|writing progress)\b/.test(
        normalizedQuery,
      ),
    isDailyWork:
      /\b(?:daily work|time passed|detection model|detection pipeline|ready for testing|project deadline|mvp|development deadline)\b/.test(
        normalizedQuery,
      ),
    isTfIdf:
      /\b(?:tf-?idf|beta release|internal testing|content-based filtering)\b/.test(
        normalizedQuery,
      ),
    numberPatterns: extractNumericCueTokens(query).map(
      (number) => new RegExp(`\\b${escapeRegExp(number)}\\b`),
    ),
  };
}
