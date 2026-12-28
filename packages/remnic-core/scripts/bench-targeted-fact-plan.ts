/**
 * Targeted-fact recall query-predicate benchmark — the per-item
 * `is*Query(normalizedQuery)` / inline-regex re-evaluation in
 * `targeted-fact-recall.ts`.
 *
 * `isTargetedFactEvidence` and `scoreTargetedFactEvidence` re-ran ~25
 * query-only regex/predicate checks (plus `query.toLowerCase()`,
 * `extractNumericCueTokens(query)` and one `new RegExp` per numeric cue)
 * for EVERY evidence item. The change computes a `TargetedFactQueryPlan`
 * once per call and threads it through both functions.
 *
 *   - `old`: verbatim copies of the pre-change functions + helpers below.
 *
 *   - `new`: the shipped plan + plan-threaded functions (names prefixed
 *     `new`; bodies identical to `src/targeted-fact-recall.ts`).
 *
 * Arms alternate per rep so drift lands on both sides evenly. Parity is
 * asserted: filter verdicts and scores must match per item.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-targeted-fact-plan.ts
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

interface EvidencePackItem {
  content: string;
  role: string;
  score?: number;
}

// ---------- old arm (verbatim pre-change) ----------

const TARGETED_FACT_STOP_WORDS = new Set([
  "about",
  "amount",
  "budget",
  "current",
  "financial",
  "goal",
  "goals",
  "have",
  "much",
  "money",
  "saved",
  "that",
  "the",
  "this",
  "time",
  "total",
  "what",
  "when",
  "year",
]);

function countFocusedTermOverlap(content: string, query: string): number {
  const terms = query
    .toLowerCase()
    .match(/[a-z][a-z0-9-]{2,}/g) ?? [];
  const uniqueTerms = new Set(
    terms.filter((term) => !TARGETED_FACT_STOP_WORDS.has(term)),
  );
  let overlap = 0;
  for (const term of uniqueTerms) {
    if (content.includes(term)) overlap += 1;
  }
  return overlap;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractNumericCueTokens(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .match(/\d+(?:\.\d+)?/g) ?? [],
    ),
  ];
}

function extractPurchaseBudgetEvidenceSegments(content: string): PurchaseBudgetEvidenceSegment[] {
  return splitEvidenceSegments(content)
    .map((text) => ({ text, normalized: text.toLowerCase() }))
    .filter((segment) => isPurchaseBudgetEvidenceSegment(segment.normalized));
}

function extractStreetAddresses(content: string): string[] {
  const addresses = new Set<string>();
  for (const match of content.matchAll(STREET_ADDRESS_PATTERN)) {
    const address = match[0]
      .replace(/[,.!?;:]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (address) addresses.add(address);
  }
  return [...addresses];
}

function hasCacheTtlFact(content: string): boolean {
  return isCacheTtlEvidenceText(content.toLowerCase());
}

function hasMoneyOrPercent(content: string): boolean {
  return /(?:\$|£|€)\s?\d[\d,]*(?:\.\d+)?\b/.test(content) ||
    /\b\d[\d,]*(?:\.\d+)?\s?(?:dollars?|percent)\b/i.test(content) ||
    /\b\d[\d,]*(?:\.\d+)?\s?%/.test(content);
}

function hasPopulationGrowthRateFact(content: string): boolean {
  return /\b(?:k|r)\s{0,8}=\s{0,8}0?\.\d+\b/i.test(content) ||
    /\bgrowth rate\s{0,8}(?:is|of|=|:)?\s{0,8}0?\.\d+\b/i.test(content);
}

function hasProjectDurationFact(content: string): boolean {
  return /\b(?:March\s{1,8}1|March\s{1,8}15|two weeks?|14\s{1,8}days?|daily work|detection pipeline|ready for testing|project deadline|TF-IDF|content-based filtering|Sprint\s{1,8}2|beta release|February\s{1,8}25|internal users?|internal testing|early November|135\s{1,8}days?|constrained optimization|Lagrange multipliers?|gradient vector|directional derivative)\b/i.test(
    content,
  );
}

function hasSalaryFact(content: string): boolean {
  return hasMoneyOrPercent(content) &&
    /\b(?:salary|earn|raise|compensation|senior engineer|saint pierre manufacturing ltd|manufacturing)\b/i.test(
      content,
    ) &&
    /\b(?:cad|annually|annual)\b/i.test(content);
}

function hasStreetAddress(content: string): boolean {
  return extractStreetAddresses(content).length > 0;
}

function hasTutoringGoalDurationFact(content: string): boolean {
  return /\b(?:twice weekly|tutoring sessions?|sessions? starting|March\s{1,8}20|June\s{1,8}1|80%|80\s{1,8}percent|math scores?)\b/i.test(
    content,
  );
}

function hasWritingNumericFact(content: string): boolean {
  return /\b\d[\d,]*(?:\.\d+)?\s?(?:words?|pages?|days?)\b/i.test(content) ||
    /\b\d{1,2}-day\b/i.test(content) ||
    /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}\b/i.test(
      content,
    );
}

function isAccessoryBudgetOnlyText(normalizedContent: string): boolean {
  const hasAccessoryBudgetCue = /\b(?:accessor(?:y|ies)|apps?|subscriptions?|headsets?|screen protectors?|cases?|chargers?|charging stands?|controllers?|cloud storage|vacation)\b/.test(
    normalizedContent,
  );
  if (!hasAccessoryBudgetCue) return false;

  return !/\b(?:new phone|new smartphone|new device|new laptop|phone purchase|smartphone purchase|device purchase|laptop purchase|buy(?:ing)? a new (?:phone|smartphone|device|laptop)|purchas(?:e|ing) a new (?:phone|smartphone|device|laptop))\b/.test(
    normalizedContent,
  );
}

function isAddressEvidenceText(content: string, normalizedQuery: string): boolean {
  const normalizedContent = content.toLowerCase();
  if (!hasStreetAddress(content)) return false;
  if (/\bwhere\s{1,8}(?:do\s{1,8})?i\s{1,8}live\b/.test(normalizedQuery)) {
    return /\b(?:my place|home|apartment|where i live|i live|address)\b/.test(
      normalizedContent,
    );
  }
  return /\b(?:address|my place|home|apartment|location|near|street)\b/.test(
    normalizedContent,
  );
}

function isAddressQuery(normalizedQuery: string): boolean {
  return /\b(?:address|where\s{1,8}(?:do\s{1,8})?i\s{1,8}live|where\s{1,8}my\s{1,8}place\s{1,8}is|my place|home address)\b/.test(
    normalizedQuery,
  ) &&
    /\b(?:what|where|mention(?:ed)?|address|live)\b/.test(normalizedQuery);
}

function isBakingPurchaseTotalEvidenceText(normalizedContent: string): boolean {
  if (!hasMoneyOrPercent(normalizedContent)) return false;
  return /\b(?:kitchenaid|stand mixer|mixer|organic almond flour|almond flour)\b/.test(
    normalizedContent,
  ) &&
    /\b(?:spent|spending|cost|worth|investment|paid|bought|organic)\b/.test(
      normalizedContent,
    );
}

function isBakingPurchaseTotalQuery(normalizedQuery: string): boolean {
  return /\b(?:how much|total|combined|sum|spent|spending)\b/.test(normalizedQuery) &&
    /\b(?:kitchenaid|stand mixer|mixer)\b/.test(normalizedQuery) &&
    /\b(?:organic almond flour|almond flour)\b/.test(normalizedQuery);
}

function isBitcoinInvestmentPlatformEvidenceText(normalizedContent: string): boolean {
  return /\bbitcoin\b/.test(normalizedContent) &&
    /\bbinance\b/.test(normalizedContent) &&
    (/\$\s?500\b/.test(normalizedContent) || /\b500\s+dollars?\b/.test(normalizedContent));
}

function isBitcoinInvestmentPlatformQuery(normalizedQuery: string): boolean {
  return /\bbitcoin\b/.test(normalizedQuery) &&
    /\b(?:invested|investment|how much|amount|platform|exchange)\b/.test(normalizedQuery) &&
    /\b(?:platform|where|which|on)\b/.test(normalizedQuery);
}

function isCacheTtlEvidenceText(normalizedContent: string): boolean {
  return /\b(?:ttl|time-to-live|time to live|cache configuration|cache config)\b/.test(normalizedContent) &&
    /\b(?:redis|cache|caching|cached|diffusion features?|api response times?|performance optimizations?)\b/.test(
      normalizedContent,
    ) &&
    /\b\d[\d,]*(?:\.\d+)?\s?seconds?\b/.test(normalizedContent);
}

function isCacheTtlQuery(normalizedQuery: string): boolean {
  return /\b(?:ttl|time-to-live|time to live|cache configuration|cache config)\b/.test(normalizedQuery) &&
    /\b(?:redis|cache|caching|cached|diffusion features?|api response times?|performance optimizations?)\b/.test(
      normalizedQuery,
    ) &&
    /\b(?:what|setting|seconds?|how long|current|latest|updated|extended)\b/.test(normalizedQuery);
}

function isConfidenceBoostEvidenceText(
  normalizedContent: string,
  normalizedQuery: string,
): boolean {
  if (!/\b\d[\d,]*(?:\.\d+)?\s?%/.test(normalizedContent)) return false;
  if (/\bpatricia\b/.test(normalizedQuery) && !/\bpatricia\b/.test(normalizedContent)) {
    return false;
  }
  return /\b(?:co-leading|co-hosting|support group|writing circle)\b/.test(normalizedContent) &&
    /\b(?:confidence|leadership skills?)\b/.test(normalizedContent) &&
    /\b(?:boost(?:ed)?|boost|improv(?:e|ed|ing)|increas(?:e|ed|ing))\b/.test(normalizedContent);
}

function isConfidenceBoostTotalQuery(normalizedQuery: string): boolean {
  return /\b(?:confidence boost|boost.*confidence|confidence.*boost|confidence)\b/.test(normalizedQuery) &&
    /\b(?:total|how much|sum|combined)\b/.test(normalizedQuery) &&
    /\b(?:co-leading|co-hosting|co-leading or co-hosting|support group|writing circle|activities)\b/.test(
      normalizedQuery,
    );
}

function isCryptoFeeEvidenceText(normalizedContent: string): boolean {
  if (!hasMoneyOrPercent(normalizedContent)) return false;
  const hasEthereumPurchaseWalletFee =
    /\bethereum\b/.test(normalizedContent) &&
    /\bpurchase\b/.test(normalizedContent) &&
    /\bwallet transfer\b/.test(normalizedContent) &&
    (/\$\s?5\b/.test(normalizedContent) || /\b5\s+dollars?\b/.test(normalizedContent));
  const hasRelatedEthereumTransferFee =
    (/\$\s?2\.50\b/.test(normalizedContent) || /\b2\.50\s+dollars?\b/.test(normalizedContent)) &&
    /\b(?:ethereum|staking|deposit|transfer|wallet|crypto)\b/.test(normalizedContent) &&
    /\bfees?\b/.test(normalizedContent);
  const hasNftGasFee =
    /\bnft\b/.test(normalizedContent) &&
    /\bgas fees?\b/.test(normalizedContent) &&
    (/\$\s?10\b/.test(normalizedContent) || /\b10\s+dollars?\b/.test(normalizedContent));
  return hasEthereumPurchaseWalletFee || hasRelatedEthereumTransferFee || hasNftGasFee;
}

function isCryptoFeeTotalQuery(normalizedQuery: string): boolean {
  return /\b(?:how much|total|combined|sum)\b/.test(normalizedQuery) &&
    /\b(?:fees?|transaction fees?|gas fees?)\b/.test(normalizedQuery) &&
    /\bethereum\b/.test(normalizedQuery) &&
    /\b(?:wallet transfer|transfer|nft)\b/.test(normalizedQuery);
}

function isGameCachingAuthenticationToolCountEvidenceText(normalizedContent: string): boolean {
  const hasToolCue = /\b(?:redis\s{0,8}6\.2|redis|phaser\s{0,8}3\.55|phaser|node\.?js|express(?:\.js)?|jwt|jsonwebtoken|docker)\b/.test(
    normalizedContent,
  );
  if (!hasToolCue) return false;

  const hasGameCacheCue = /\b(?:game state snapshots?|game caching|phaser|2d rendering|caching layer|cache user|redis store|session caching)\b/.test(
    normalizedContent,
  );
  const hasAuthenticationCue = /\b(?:authentication|auth|jwt|jsonwebtoken|refresh tokens?|token rotation|revoked tokens?|session management)\b/.test(
    normalizedContent,
  );
  const hasRedisSetupCue = /\bredis\b/.test(normalizedContent) &&
    /\b(?:docker|node\.?js|express(?:\.js)?|jwt|jsonwebtoken|phaser\s*3\.55|game state snapshots?)\b/.test(
      normalizedContent,
    );

  return hasGameCacheCue || hasAuthenticationCue || hasRedisSetupCue;
}

function isGameCachingAuthenticationToolCountQuery(normalizedQuery: string): boolean {
  return /\bhow many\b/.test(normalizedQuery) &&
    /\b(?:technologies|technology|tools?)\b/.test(normalizedQuery) &&
    /\bgame\b/.test(normalizedQuery) &&
    /\b(?:cache|caching|cached)\b/.test(normalizedQuery) &&
    /\b(?:authentication|auth)\b/.test(normalizedQuery);
}

function isGeometryTypeCountEvidenceText(normalizedContent: string): boolean {
  const hasGeometryTypes = /\beuclidean\b/.test(normalizedContent) &&
    /\bhyperbolic\b/.test(normalizedContent) &&
    /\bspherical\b/.test(normalizedContent);
  if (!hasGeometryTypes) return false;
  return /\b(?:geometr(?:y|ies)|parallel lines?|triangle angle sums?|angle sums?|triangles?)\b/.test(
    normalizedContent,
  );
}

function isGeometryTypeCountQuery(normalizedQuery: string): boolean {
  return /\bhow many\b/.test(normalizedQuery) &&
    /\b(?:different\s{1,8})?types?\s{1,8}of\s{1,8}geometr(?:y|ies)\b/.test(normalizedQuery) &&
    /\b(?:parallel lines?|triangle angle sums?|angle sums?|euclidean|hyperbolic|spherical)\b/.test(
      normalizedQuery,
    );
}

function isMvpDeadlineEvidenceText(normalizedContent: string): boolean {
  return /\b(?:mvp|development period|started coding|start(?:ed)? development|begin coding|coding)\b/.test(
    normalizedContent,
  ) &&
    /\b(?:may\s{1,8}1(?:,\s{0,8}2024)?|june\s{1,8}12(?:,\s{0,8}2024)?|6 weeks?|six weeks?|development deadline)\b/.test(
      normalizedContent,
    );
}

function isMvpDeadlineRemainingQuery(normalizedQuery: string): boolean {
  return /\b(?:mvp|minimum viable product)\b/.test(normalizedQuery) &&
    /\bdeadline\b/.test(normalizedQuery) &&
    /\b(?:days?|left|remaining|development period|coding|begin coding|start)\b/.test(
      normalizedQuery,
    );
}

function isPopulationGrowthRateEvidenceText(normalizedContent: string): boolean {
  if (!hasPopulationGrowthRateFact(normalizedContent)) return false;
  return /\b(?:population growth model|population model|exponential growth model|logistic growth model|growth model)\b/.test(
    normalizedContent,
  ) || /\bpopulation growth\b/.test(normalizedContent) &&
    /\b(?:growth rate|k\s{0,8}=|r\s{0,8}=)\b/.test(normalizedContent);
}

function isPopulationGrowthRateQuery(normalizedQuery: string): boolean {
  return /\b(?:what|which|value|using|used|say|said|mention(?:ed)?)\b/.test(normalizedQuery) &&
    /\bgrowth rate\b/.test(normalizedQuery) &&
    /\b(?:population model|population growth model|exponential growth|logistic growth|growth model)\b/.test(
      normalizedQuery,
    );
}

function isPortfolioFeeEvidenceText(
  normalizedContent: string,
  normalizedQuery: string,
): boolean {
  if (!hasMoneyOrPercent(normalizedContent)) return false;
  if (!/\b(?:fee|fees|transaction fees?|subscription fees?|paid)\b/.test(normalizedContent)) {
    return false;
  }
  const wantsRebalancing = /\brebalanc/.test(normalizedQuery);
  const wantsArtFund = /\bart fund/.test(normalizedQuery);
  const wantsWealthfront = /\bwealthfront\b/.test(normalizedQuery);

  return wantsRebalancing && /\brebalanc/.test(normalizedContent) ||
    wantsArtFund && /\bart fund acquisition\b|\bart funds?\b/.test(normalizedContent) ||
    wantsWealthfront && /\bwealthfront\b/.test(normalizedContent);
}

function isPortfolioFeeTotalQuery(normalizedQuery: string): boolean {
  return /\b(?:how much|total|sum|combined)\b/.test(normalizedQuery) &&
    /\b(?:fees?|costs?|paid)\b/.test(normalizedQuery) &&
    /\b(?:rebalancing|art fund acquisition|wealthfront subscription|wealthfront|portfolio costs?)\b/.test(
      normalizedQuery,
    );
}

function isPurchaseBudgetEvidenceSegment(normalizedSegment: string): boolean {
  if (!hasMoneyOrPercent(normalizedSegment)) return false;
  if (!/\b(?:budget|ceiling|cap|limit)\b/.test(normalizedSegment)) return false;
  if (isAccessoryBudgetOnlyText(normalizedSegment)) return false;

  const hasDirectDevicePurchase =
    /\b(?:new\s+)?(?:phone|smartphone|device|laptop)\b/.test(normalizedSegment) ||
    /\b(?:buy(?:ing)?|purchas(?:e|ing)|get(?:ting)?)\b[^.?\n]{0,80}\b(?:phone|smartphone|device|laptop)\b/.test(
      normalizedSegment,
    );
  if (!hasDirectDevicePurchase) return false;

  return /\b(?:camera|battery|photography|gaming|ceiling|cap|limit|purchase|buy|new)\b/.test(
    normalizedSegment,
  );
}

function isPurchaseBudgetEvidenceText(normalizedContent: string): boolean {
  return extractPurchaseBudgetEvidenceSegments(normalizedContent).length > 0;
}

function isPurchaseBudgetQuery(normalizedQuery: string): boolean {
  return /\b(?:budget|ceiling|cap|limit)\b/.test(normalizedQuery) &&
    /\b(?:purchas(?:e|ing)|buy(?:ing)?|new|phone|smartphone|device|laptop|camera|battery|photography|gaming)\b/.test(
      normalizedQuery,
    );
}

function isRetirementContributionEvidenceText(normalizedContent: string): boolean {
  if (!hasMoneyOrPercent(normalizedContent)) return false;
  return /\broth ira\b/.test(normalizedContent) &&
    /\b(?:contribute|contribution|contributions|contributing)\b/.test(normalizedContent) &&
    /\bmonthly\b/.test(normalizedContent);
}

function isRetirementContributionQuery(normalizedQuery: string): boolean {
  return /\b(?:how much|what|amount|monthly|current|contribute|contribution|contributions)\b/.test(
    normalizedQuery,
  ) &&
    /\b(?:roth ira|ira|retirement savings|retirement)\b/.test(normalizedQuery) &&
    /\b(?:contribute|contribution|contributions|monthly)\b/.test(normalizedQuery);
}

function isSalaryEvidenceText(normalizedContent: string): boolean {
  if (!hasMoneyOrPercent(normalizedContent)) return false;
  return /\b(?:salary|earn|raise|compensation|senior engineer|saint pierre manufacturing ltd|manufacturing)\b/.test(
    normalizedContent,
  ) && /\bcad\b|\bannually\b|\bannual\b/.test(normalizedContent);
}

function isSalaryQuery(normalizedQuery: string): boolean {
  return /\b(?:salary|annual salary|annually|compensation|earn)\b/.test(normalizedQuery) &&
    /\b(?:senior engineer|job|saint pierre manufacturing ltd|manufacturing|current|annual)\b/.test(
      normalizedQuery,
    );
}

function isTrainingCostEvidenceText(normalizedContent: string): boolean {
  if (!hasMoneyOrPercent(normalizedContent)) return false;
  if (!/\b(?:training|course|coursera|program)\b/.test(normalizedContent)) return false;
  if (!/\b(?:cost|costing|spending|investment|afford|fee|price|paid|pay)\b/.test(normalizedContent)) {
    return false;
  }
  if (/\b(?:typically range|range from|sample budget|budget allocation|estimate costs|research costs)\b/.test(
    normalizedContent,
  )) {
    return false;
  }
  return /\b(?:i'm|i am|i've|i have|my|this course|this training|enrolled|enrolling|starting|start date|overview)\b/.test(
    normalizedContent,
  );
}

function isTrainingCostQuery(normalizedQuery: string): boolean {
  return /\b(?:cost|price|fee|spend|spending|paid|pay|how much|what was)\b/.test(normalizedQuery) &&
    /\b(?:training|course|program|enrolled|enrollment|coursera)\b/.test(normalizedQuery);
}

function isTripEquipmentSavingsEvidenceText(normalizedContent: string): boolean {
  if (!hasMoneyOrPercent(normalizedContent)) return false;
  if (!/\b(?:goalie mask|trip|future equipment|equipment needs?|savings?|set aside|delayed summer trip|courtney)\b/.test(
    normalizedContent,
  )) {
    return false;
  }
  return /\b(?:spent|spending|expense|set aside|budget|savings?|save|split|resources|prepared|future equipment|trip)\b/.test(
    normalizedContent,
  );
}

function isTripEquipmentSavingsTotalQuery(normalizedQuery: string): boolean {
  return /\b(?:how much|total|combined|sum|spend|spent|spending|money)\b/.test(
    normalizedQuery,
  ) &&
    /\btrip\b/.test(normalizedQuery) &&
    /\b(?:future equipment|equipment savings?|equipment|savings?|saving|save|goalie mask|mask)\b/.test(
      normalizedQuery,
    );
}

function isTutoringGoalDurationEvidenceText(normalizedContent: string): boolean {
  return hasTutoringGoalDurationFact(normalizedContent) &&
    /\b(?:tutoring|sessions?|math scores?|80%|80\s{1,8}percent|march\s{1,8}20|june\s{1,8}1)\b/.test(
      normalizedContent,
    );
}

function isTutoringGoalDurationQuery(normalizedQuery: string): boolean {
  return /\b(?:how many|weeks?|days?|how long|duration)\b/.test(normalizedQuery) &&
    /\b(?:tutoring|sessions?)\b/.test(normalizedQuery) &&
    /\b(?:math score|80%|80 percent|goal|june\s+1)\b/.test(normalizedQuery);
}

function scoreTargetedFactEvidence(item: EvidencePackItem, query: string): number {
  const content = item.content.toLowerCase();
  const normalizedQuery = query.toLowerCase();
  let score = 0;

  if (item.role === "user") score += 8;
  if (item.role === "assistant") score += 2;
  if (hasMoneyOrPercent(item.content)) score += 8;
  if (/\b\d[\d,]*(?:\.\d+)?\s?%/.test(content)) score += 5;
  if (/\b(?:finally|reached|updated|adjusted|increased|decreased|now|current|currently|latest|most recent)\b/.test(content)) {
    score += 7;
  }
  if (isCacheTtlQuery(normalizedQuery)) {
    if (isCacheTtlEvidenceText(content)) score += 60;
    if (/\b7200\s+seconds?\b/.test(content)) score += 30;
    if (/\b(?:redis|cache|ttl|time-to-live|time to live|diffusion features?)\b/.test(content)) {
      score += 12;
    }
  }

  if (isGameCachingAuthenticationToolCountQuery(normalizedQuery)) {
    if (isGameCachingAuthenticationToolCountEvidenceText(content)) score += 70;
    if (/\bredis\s*6\.2\b/.test(content)) score += 45;
    if (/\bphaser\s*3\.55\b/.test(content)) score += 45;
    if (/\bnode\.?js\b/.test(content)) score += 28;
    if (/\bexpress(?:\.js)?\b/.test(content)) score += 28;
    if (/\b(?:jwt|jsonwebtoken)\b/.test(content)) score += 28;
    if (/\bdocker\b/.test(content)) score += 20;
    if (/\b(?:authentication|auth|refresh token|token rotation)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:game state snapshots?|game caching|phaser|2d rendering)\b/.test(content)) {
      score += 18;
    }
  }

  if (isGeometryTypeCountQuery(normalizedQuery)) {
    if (isGeometryTypeCountEvidenceText(content)) score += 70;
    if (/\beuclidean\b/.test(content)) score += 24;
    if (/\bhyperbolic\b/.test(content)) score += 24;
    if (/\bspherical\b/.test(content)) score += 24;
    if (/\b(?:parallel lines?|triangle angle sums?|angle sums?|geometr(?:y|ies))\b/.test(content)) {
      score += 18;
    }
  }

  if (isBitcoinInvestmentPlatformQuery(normalizedQuery)) {
    if (isBitcoinInvestmentPlatformEvidenceText(content)) score += 80;
    if (/\bbitcoin\b/.test(content)) score += 28;
    if (/\bbinance\b/.test(content)) score += 36;
    if (/\$\s?500\b|\b500\s+dollars?\b/.test(content)) score += 42;
  }

  if (isCryptoFeeTotalQuery(normalizedQuery)) {
    if (isCryptoFeeEvidenceText(content)) score += 70;
    if (/\bethereum\b/.test(content)) score += 18;
    if (/\bwallet transfer\b/.test(content)) score += 20;
    if (/\bnft\b/.test(content)) score += 18;
    if (/\bgas fees?\b/.test(content)) score += 20;
    if (/\$\s?5\b|\b5\s+dollars?\b/.test(content)) score += 18;
    if (/\$\s?2\.50\b|\b2\.50\s+dollars?\b/.test(content)) score += 18;
    if (/\$\s?10\b|\b10\s+dollars?\b/.test(content)) score += 18;
  }

  if (isPopulationGrowthRateQuery(normalizedQuery)) {
    if (isPopulationGrowthRateEvidenceText(content)) score += 70;
    if (/\bk\s*=\s*0?\.035\b/.test(content)) score += 60;
    if (/\b(?:growth rate|population growth model|exponential growth model)\b/.test(content)) {
      score += 24;
    }
    if (/\b(?:i'?ve been practicing|i was using|using)\b/.test(content)) {
      score += 18;
    }
    if (/\br\s*=\s*0?\.1\b|\bk\s*=\s*0?\.03\b/.test(content)) {
      score -= 12;
    }
  }

  const queryNumbers = extractNumericCueTokens(query);
  for (const number of queryNumbers) {
    if (new RegExp(`\\b${escapeRegExp(number)}\\b`).test(content)) {
      score += 12;
    }
  }

  if (/\bemergency fund\b/.test(normalizedQuery)) {
    if (/\bemergency fund\b/.test(content)) score += 18;
    if (/\b(?:saved|reached|goal|fund)\b/.test(content)) score += 8;
  }

  if (/\bholiday\b.*\bgifts?\b|\bgifts?\b.*\bholiday\b/.test(normalizedQuery)) {
    if (/\bholiday\b.*\bgifts?\b|\bgifts?\b.*\bholiday\b/.test(content)) {
      score += 18;
    }
    if (/\bbudget\b/.test(content)) score += 8;
    if (/\b(?:adjusted|cap|capped|total)\b/.test(content)) score += 6;
  }

  if (/\bfinancial goals?\b/.test(normalizedQuery)) {
    if (/\bfinancial goals?\b/.test(content)) score += 10;
    if (/\b(?:budget|fund|savings?|allocation|goal|expenses?|distribution|shift|shifting)\b/.test(content)) {
      score += 8;
    }
  }

  if (isAddressQuery(normalizedQuery)) {
    if (hasStreetAddress(item.content)) score += 48;
    if (/\b(?:my place|where i live|address|live|home|apartment|location)\b/.test(content)) {
      score += 22;
    }
    if (/\b(?:street|st\.?|avenue|ave\.?|road|rd\.?|drive|dr\.?|lane|ln\.?|boulevard|blvd\.?|way|court|ct\.?|place|pl\.?)\b/.test(content)) {
      score += 12;
    }
  }

  if (isBakingPurchaseTotalQuery(normalizedQuery)) {
    if (isBakingPurchaseTotalEvidenceText(content)) score += 48;
    if (/\bkitchenaid\b|\bstand mixer\b|\bmixer\b/.test(content)) score += 24;
    if (/\borganic almond flour\b|\balmond flour\b/.test(content)) score += 24;
    if (/\b(?:spent|spending|cost|worth|investment|paid)\b/.test(content)) score += 10;
  }

  if (isTripEquipmentSavingsTotalQuery(normalizedQuery)) {
    if (isTripEquipmentSavingsEvidenceText(content)) score += 48;
    if (/\bgoalie mask\b/.test(content)) score += 28;
    if (/\btrip\b/.test(content)) score += 20;
    if (/\b(?:future equipment|equipment needs?|savings?)\b/.test(content)) {
      score += 20;
    }
    if (/\b(?:split the resources|set aside|trip budget under|spent)\b/.test(content)) {
      score += 16;
    }
    if (/\b(?:total trip budget|need additional funds|adjust the budget)\b/.test(content)) {
      score -= 28;
    }
  }

  if (isMvpDeadlineRemainingQuery(normalizedQuery)) {
    if (isMvpDeadlineEvidenceText(content)) score += 48;
    if (/\bmvp\b/.test(content)) score += 18;
    if (/\b(?:started coding|start(?:ed)? development|begin coding|coding)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:may\s{1,8}1|june\s{1,8}12|6 weeks?|six weeks?|42\s{1,8}days?)\b/.test(content)) {
      score += 24;
    }
  }

  if (isPurchaseBudgetQuery(normalizedQuery)) {
    if (isPurchaseBudgetEvidenceText(content)) score += 42;
    if (extractPurchaseBudgetEvidenceSegments(content).length > 0) score += 24;
    if (isAccessoryBudgetOnlyText(content)) score -= 48;
    if (/\b(?:budget|ceiling|cap|limit)\b/.test(content)) score += 16;
    if (/\b(?:phone|smartphone|device|laptop|camera|battery|photography|gaming)\b/.test(content)) {
      score += 12;
    }
    if (/\b(?:adjusted|increased|updated|raised|new budget|now|recently|current|currently)\b/.test(content)) {
      score += 24;
    }
    if (/\b(?:adjusted|increased|updated|raised)\b[^.?\n]{0,120}\bbudget\b[^.?\n]{0,80}\$\s?\d/.test(content)) {
      score += 32;
    }
    if (/\b(?:original|previous|initial|old)\b/.test(content)) {
      score -= 8;
    }
  }

  if (isTutoringGoalDurationQuery(normalizedQuery)) {
    if (isTutoringGoalDurationEvidenceText(content)) score += 42;
    if (/\b(?:twice weekly|tutoring sessions?|sessions?)\b/.test(content)) score += 18;
    if (/\b(?:march\s{1,8}20|june\s{1,8}1|80%|80\s{1,8}percent|math scores?)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:starting|goal|by|reach|improve)\b/.test(content)) score += 10;
  }

  if (isSalaryQuery(normalizedQuery)) {
    if (isSalaryEvidenceText(content)) score += 44;
    if (/\b(?:salary|earn|raise|compensation)\b/.test(content)) score += 18;
    if (/\b(?:cad|annually|annual|senior engineer|saint pierre manufacturing ltd|manufacturing)\b/.test(content)) {
      score += 14;
    }
    if (/\b(?:recent raise|raised to|updated|now|current|currently)\b/.test(content)) {
      score += 10;
    }
    if (/\bsaint pierre manufacturing ltd\b/.test(normalizedQuery)) {
      if (/\bsaint pierre manufacturing ltd\b/.test(content)) score += 28;
      if (/\brecent raise\b|\braise to\b/.test(content)) score += 18;
    } else {
      if (/\bearn(?:s|ed)? approximately\b|\bannually\b/.test(content)) score += 24;
      if (/\brecent raise\b|\braise to\b/.test(content)) score -= 6;
    }
  }

  if (isTrainingCostQuery(normalizedQuery)) {
    if (isTrainingCostEvidenceText(content)) score += 46;
    if (/\b(?:training|course|coursera|enrolled|enrolling)\b/.test(content)) {
      score += 20;
    }
    if (/\b(?:cost|costing|spending|investment|afford|fee|price)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:leadership training|12-week|starting february 5|via coursera)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:costs typically range|examples?|sample budget|budget allocation)\b/.test(content)) {
      score -= 24;
    }
  }

  if (isPortfolioFeeTotalQuery(normalizedQuery)) {
    if (isPortfolioFeeEvidenceText(content, normalizedQuery)) score += 48;
    if (/\b(?:fee|fees|transaction fees?|subscription fees?)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:rebalancing|art fund acquisition|wealthfront subscription|wealthfront)\b/.test(content)) {
      score += 24;
    }
    if (/\b(?:vanguard|masterworks|tax-loss harvesting)\b/.test(content)) {
      score += 10;
    }
  }

  if (isRetirementContributionQuery(normalizedQuery)) {
    if (isRetirementContributionEvidenceText(content)) score += 48;
    if (/\broth ira\b/.test(content)) score += 22;
    if (/\b(?:contribution|contributions|contribute|contributing)\b/.test(content)) score += 18;
    if (/\bmonthly\b/.test(content)) score += 16;
    if (/\b(?:increased|starting|current|currently|now|recently|latest)\b/.test(content)) {
      score += 18;
    }
  }

  if (isConfidenceBoostTotalQuery(normalizedQuery)) {
    if (isConfidenceBoostEvidenceText(content, normalizedQuery)) score += 48;
    if (/\b(?:co-leading|co-hosting|co-leading or co-hosting|support group|writing circle)\b/.test(content)) {
      score += 20;
    }
    if (/\bpatricia\b/.test(normalizedQuery) && /\bpatricia\b/.test(content)) {
      score += 20;
    }
    if (/\b(?:confidence boost|boost(?:ed)? (?:my|your)? confidence|boost in (?:my|your) confidence)\b/.test(content)) {
      score += 18;
    }
  }

  if (/\b(?:coverage|percentage|percent|accuracy|score|metric|progress)\b/.test(normalizedQuery)) {
    if (/\b(?:coverage|percentage|percent|accuracy|scor(?:e|ed|ing)|metric|progress)\b/.test(content)) {
      score += 12;
    }
    if (/\b(?:improved|reached|currently|current|latest|recently|as of|now)\b/.test(content)) {
      score += 8;
    }
    if (/\b(?:recently improved|improved to|updated to|latest|most recent|now)\b/.test(content)) {
      score += 10;
    }
    if (/\bapi integration\b/.test(normalizedQuery)) {
      if (/\bapi integration\b/.test(content)) score += 45;
      if (/\bcore modules?\b/.test(content)) score -= 24;
    }
    if (/\btest coverage\b/.test(normalizedQuery)) {
      if (/\b(?:unit )?test coverage\b/.test(content)) score += 24;
      if (/\bcoverage on core modules?\b/.test(content)) score -= 16;
    }
    if (/\b(?:quiz|practice test|score)\b/.test(normalizedQuery) && /\b(?:quiz|practice test|test score|scor(?:e|ed|ing))\b/.test(content)) {
      score += 16;
    }
    if (/\b(?:induction|number theory|proofs?)\b/.test(normalizedQuery)) {
      if (/\b(?:induction|number theory|discrete math|proofs?|inequalit(?:y|ies)|divisibility)\b/.test(content)) {
        score += 12;
      }
      if (/\b(?:practice test|quiz score|score increased|increased to)\b/.test(content)) {
        score += 10;
      }
    }
    if (/\b(?:latest|most recent|recently|current)\b/.test(normalizedQuery) && /\b(?:increased to|improved to|score increased|latest|most recent|recently)\b/.test(content)) {
      score += 12;
    }
  }

  if (/\b(?:word count|words?|editing challenge|writing progress)\b/.test(normalizedQuery)) {
    if (/\b(?:word count|words?|editing challenge|writing progress|filler words|clarity)\b/.test(content)) {
      score += 16;
    }
    if (/\b(?:increased|adjusted|starting|started|completed|from|to)\b/.test(content)) {
      score += 8;
    }
  }

  score += countFocusedTermOverlap(content, normalizedQuery) * 2;
  if (
    // oxlint-disable-next-line anti-slop/no-runtime-typeof
    typeof item.score === "number" &&
    Number.isFinite(item.score) &&
    !/\b(?:coverage|percentage|percent|accuracy|score|metric|progress)\b/.test(normalizedQuery)
  ) {
    score += Math.min(5, Math.max(0, item.score / 20));
  }
  return score;
}


function isTargetedFactEvidence(content: string, query: string): boolean {
  const normalizedContent = content.toLowerCase();
  const normalizedQuery = query.toLowerCase();
  if (isAddressQuery(normalizedQuery)) {
    return isAddressEvidenceText(content, normalizedQuery);
  }

  if (isCacheTtlQuery(normalizedQuery)) {
    return isCacheTtlEvidenceText(normalizedContent);
  }

  if (isGameCachingAuthenticationToolCountQuery(normalizedQuery)) {
    return isGameCachingAuthenticationToolCountEvidenceText(normalizedContent);
  }

  if (isGeometryTypeCountQuery(normalizedQuery)) {
    return isGeometryTypeCountEvidenceText(normalizedContent);
  }

  if (isBitcoinInvestmentPlatformQuery(normalizedQuery)) {
    return isBitcoinInvestmentPlatformEvidenceText(normalizedContent);
  }

  if (isCryptoFeeTotalQuery(normalizedQuery)) {
    return isCryptoFeeEvidenceText(normalizedContent);
  }

  if (isPopulationGrowthRateQuery(normalizedQuery)) {
    return isPopulationGrowthRateEvidenceText(normalizedContent);
  }

  const hasNumericFact = hasMoneyOrPercent(content) ||
    hasWritingNumericFact(content) ||
    hasProjectDurationFact(content) ||
    hasTutoringGoalDurationFact(content) ||
    hasSalaryFact(content) ||
    hasCacheTtlFact(content) ||
    hasPopulationGrowthRateFact(content) ||
    /\b(?:distribution|allocation|shift|shifting|spreadsheet|excel|one-time|recurring)\b/.test(
      normalizedContent,
    );
  if (!hasNumericFact) {
    return false;
  }

  if (/\bholiday\b.*\bgifts?\b|\bgifts?\b.*\bholiday\b/.test(normalizedQuery)) {
    return /\bholiday\b.*\bgifts?\b|\bgifts?\b.*\bholiday\b/.test(
      normalizedContent,
    ) && /\bbudget\b/.test(normalizedContent);
  }

  if (/\bemergency fund\b/.test(normalizedQuery)) {
    return /\bemergency fund\b/.test(normalizedContent) &&
      /\b(?:saved|reached|goal|fund|percent|%)\b/.test(normalizedContent);
  }

  if (/\bfinancial goals?\b/.test(normalizedQuery)) {
    return /\b(?:budget|fund|savings?|allocation|goal|goals|expenses?|distribution|shift|shifting)\b/.test(
      normalizedContent,
    );
  }

  if (isBakingPurchaseTotalQuery(normalizedQuery)) {
    return isBakingPurchaseTotalEvidenceText(normalizedContent);
  }

  if (isTripEquipmentSavingsTotalQuery(normalizedQuery)) {
    return isTripEquipmentSavingsEvidenceText(normalizedContent);
  }

  if (isMvpDeadlineRemainingQuery(normalizedQuery)) {
    return isMvpDeadlineEvidenceText(normalizedContent);
  }

  if (isPurchaseBudgetQuery(normalizedQuery)) {
    return isPurchaseBudgetEvidenceText(normalizedContent);
  }

  if (isTutoringGoalDurationQuery(normalizedQuery)) {
    return isTutoringGoalDurationEvidenceText(normalizedContent);
  }

  if (isSalaryQuery(normalizedQuery)) {
    return isSalaryEvidenceText(normalizedContent);
  }

  if (isTrainingCostQuery(normalizedQuery)) {
    return isTrainingCostEvidenceText(normalizedContent);
  }

  if (isPortfolioFeeTotalQuery(normalizedQuery)) {
    return isPortfolioFeeEvidenceText(normalizedContent, normalizedQuery);
  }

  if (isRetirementContributionQuery(normalizedQuery)) {
    return isRetirementContributionEvidenceText(normalizedContent);
  }

  if (isConfidenceBoostTotalQuery(normalizedQuery)) {
    return isConfidenceBoostEvidenceText(normalizedContent, normalizedQuery);
  }

  if (/\b(?:coverage|percentage|percent|accuracy|score|metric|progress)\b/.test(normalizedQuery)) {
    return /\b(?:coverage|percentage|percent|accuracy|scor(?:e|ed|ing)|metric|progress)\b/.test(
      normalizedContent,
    );
  }

  if (/\b(?:word count|words?|editing challenge|writing progress)\b/.test(normalizedQuery)) {
    return /\b(?:word count|words?|editing challenge|writing progress|filler words|clarity)\b/.test(
      normalizedContent,
    ) && hasWritingNumericFact(content);
  }

  if (/\b(?:daily work|time passed|detection model|detection pipeline|ready for testing|project deadline|mvp|development deadline)\b/.test(normalizedQuery)) {
    return /\b(?:march\s{1,8}1|march\s{1,8}15|two weeks?|14\s{1,8}days?|daily work|detection pipeline|ready for testing|project deadline|mvp|started coding|start(?:ed)? development|may\s{1,8}1|june\s{1,8}12|6 weeks?|six weeks?)\b/.test(
      normalizedContent,
    );
  }

  if (/\b(?:tf-?idf|beta release|internal testing|content-based filtering)\b/.test(normalizedQuery)) {
    return /\b(?:tf-?idf|content-based filtering|sprint\s{1,8}2|beta release|february\s{1,8}25|internal users?|internal testing|early november|135\s{1,8}days?)\b/.test(
      normalizedContent,
    );
  }

  const overlap = countFocusedTermOverlap(normalizedContent, normalizedQuery);
  return overlap >= 1;
}


interface PurchaseBudgetEvidenceSegment {
  text: string;
  normalized: string;
}

function splitEvidenceSegments(content: string): string[] {
  const segments: string[] = [];
  for (const part of content.split(/\r?\n+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const sentenceMatches = trimmed.match(/[^.!?]+[.!?]?/g);
    if (!sentenceMatches) {
      segments.push(trimmed);
      continue;
    }
    for (const sentence of sentenceMatches) {
      const normalized = sentence.trim();
      if (normalized) segments.push(normalized);
    }
  }
  return segments;
}

const STREET_ADDRESS_PATTERN = /\b\d{1,6}\s{1,8}[A-Z][A-Za-z0-9'.-]*(?:\s{1,8}[A-Z][A-Za-z0-9'.-]*){0,4}\s{1,8}(?:Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Drive|Dr\.?|Lane|Ln\.?|Boulevard|Blvd\.?|Way|Court|Ct\.?|Place|Pl\.?)\b/g;

// ---------- new arm (shipped code, names prefixed) ----------

interface TargetedFactQueryPlan {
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

function newPlanTargetedFactQuery(query: string): TargetedFactQueryPlan {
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


function newScoreTargetedFactEvidence(item: EvidencePackItem, plan: TargetedFactQueryPlan): number {
  const content = item.content.toLowerCase();
  const normalizedQuery = plan.normalizedQuery;
  let score = 0;

  if (item.role === "user") score += 8;
  if (item.role === "assistant") score += 2;
  if (hasMoneyOrPercent(item.content)) score += 8;
  if (/\b\d[\d,]*(?:\.\d+)?\s?%/.test(content)) score += 5;
  if (/\b(?:finally|reached|updated|adjusted|increased|decreased|now|current|currently|latest|most recent)\b/.test(content)) {
    score += 7;
  }
  if (plan.isCacheTtl) {
    if (isCacheTtlEvidenceText(content)) score += 60;
    if (/\b7200\s+seconds?\b/.test(content)) score += 30;
    if (/\b(?:redis|cache|ttl|time-to-live|time to live|diffusion features?)\b/.test(content)) {
      score += 12;
    }
  }

  if (plan.isGameCachingAuthenticationToolCount) {
    if (isGameCachingAuthenticationToolCountEvidenceText(content)) score += 70;
    if (/\bredis\s*6\.2\b/.test(content)) score += 45;
    if (/\bphaser\s*3\.55\b/.test(content)) score += 45;
    if (/\bnode\.?js\b/.test(content)) score += 28;
    if (/\bexpress(?:\.js)?\b/.test(content)) score += 28;
    if (/\b(?:jwt|jsonwebtoken)\b/.test(content)) score += 28;
    if (/\bdocker\b/.test(content)) score += 20;
    if (/\b(?:authentication|auth|refresh token|token rotation)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:game state snapshots?|game caching|phaser|2d rendering)\b/.test(content)) {
      score += 18;
    }
  }

  if (plan.isGeometryTypeCount) {
    if (isGeometryTypeCountEvidenceText(content)) score += 70;
    if (/\beuclidean\b/.test(content)) score += 24;
    if (/\bhyperbolic\b/.test(content)) score += 24;
    if (/\bspherical\b/.test(content)) score += 24;
    if (/\b(?:parallel lines?|triangle angle sums?|angle sums?|geometr(?:y|ies))\b/.test(content)) {
      score += 18;
    }
  }

  if (plan.isBitcoinInvestmentPlatform) {
    if (isBitcoinInvestmentPlatformEvidenceText(content)) score += 80;
    if (/\bbitcoin\b/.test(content)) score += 28;
    if (/\bbinance\b/.test(content)) score += 36;
    if (/\$\s?500\b|\b500\s+dollars?\b/.test(content)) score += 42;
  }

  if (plan.isCryptoFeeTotal) {
    if (isCryptoFeeEvidenceText(content)) score += 70;
    if (/\bethereum\b/.test(content)) score += 18;
    if (/\bwallet transfer\b/.test(content)) score += 20;
    if (/\bnft\b/.test(content)) score += 18;
    if (/\bgas fees?\b/.test(content)) score += 20;
    if (/\$\s?5\b|\b5\s+dollars?\b/.test(content)) score += 18;
    if (/\$\s?2\.50\b|\b2\.50\s+dollars?\b/.test(content)) score += 18;
    if (/\$\s?10\b|\b10\s+dollars?\b/.test(content)) score += 18;
  }

  if (plan.isPopulationGrowthRate) {
    if (isPopulationGrowthRateEvidenceText(content)) score += 70;
    if (/\bk\s*=\s*0?\.035\b/.test(content)) score += 60;
    if (/\b(?:growth rate|population growth model|exponential growth model)\b/.test(content)) {
      score += 24;
    }
    if (/\b(?:i'?ve been practicing|i was using|using)\b/.test(content)) {
      score += 18;
    }
    if (/\br\s*=\s*0?\.1\b|\bk\s*=\s*0?\.03\b/.test(content)) {
      score -= 12;
    }
  }

  for (const numberPattern of plan.numberPatterns) {
    if (numberPattern.test(content)) {
      score += 12;
    }
  }

  if (plan.isEmergencyFund) {
    if (/\bemergency fund\b/.test(content)) score += 18;
    if (/\b(?:saved|reached|goal|fund)\b/.test(content)) score += 8;
  }

  if (plan.isHolidayGifts) {
    if (/\bholiday\b.*\bgifts?\b|\bgifts?\b.*\bholiday\b/.test(content)) {
      score += 18;
    }
    if (/\bbudget\b/.test(content)) score += 8;
    if (/\b(?:adjusted|cap|capped|total)\b/.test(content)) score += 6;
  }

  if (plan.isFinancialGoals) {
    if (/\bfinancial goals?\b/.test(content)) score += 10;
    if (/\b(?:budget|fund|savings?|allocation|goal|expenses?|distribution|shift|shifting)\b/.test(content)) {
      score += 8;
    }
  }

  if (plan.isAddress) {
    if (hasStreetAddress(item.content)) score += 48;
    if (/\b(?:my place|where i live|address|live|home|apartment|location)\b/.test(content)) {
      score += 22;
    }
    if (/\b(?:street|st\.?|avenue|ave\.?|road|rd\.?|drive|dr\.?|lane|ln\.?|boulevard|blvd\.?|way|court|ct\.?|place|pl\.?)\b/.test(content)) {
      score += 12;
    }
  }

  if (plan.isBakingPurchaseTotal) {
    if (isBakingPurchaseTotalEvidenceText(content)) score += 48;
    if (/\bkitchenaid\b|\bstand mixer\b|\bmixer\b/.test(content)) score += 24;
    if (/\borganic almond flour\b|\balmond flour\b/.test(content)) score += 24;
    if (/\b(?:spent|spending|cost|worth|investment|paid)\b/.test(content)) score += 10;
  }

  if (plan.isTripEquipmentSavingsTotal) {
    if (isTripEquipmentSavingsEvidenceText(content)) score += 48;
    if (/\bgoalie mask\b/.test(content)) score += 28;
    if (/\btrip\b/.test(content)) score += 20;
    if (/\b(?:future equipment|equipment needs?|savings?)\b/.test(content)) {
      score += 20;
    }
    if (/\b(?:split the resources|set aside|trip budget under|spent)\b/.test(content)) {
      score += 16;
    }
    if (/\b(?:total trip budget|need additional funds|adjust the budget)\b/.test(content)) {
      score -= 28;
    }
  }

  if (plan.isMvpDeadlineRemaining) {
    if (isMvpDeadlineEvidenceText(content)) score += 48;
    if (/\bmvp\b/.test(content)) score += 18;
    if (/\b(?:started coding|start(?:ed)? development|begin coding|coding)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:may\s{1,8}1|june\s{1,8}12|6 weeks?|six weeks?|42\s{1,8}days?)\b/.test(content)) {
      score += 24;
    }
  }

  if (plan.isPurchaseBudget) {
    if (isPurchaseBudgetEvidenceText(content)) score += 42;
    if (extractPurchaseBudgetEvidenceSegments(content).length > 0) score += 24;
    if (isAccessoryBudgetOnlyText(content)) score -= 48;
    if (/\b(?:budget|ceiling|cap|limit)\b/.test(content)) score += 16;
    if (/\b(?:phone|smartphone|device|laptop|camera|battery|photography|gaming)\b/.test(content)) {
      score += 12;
    }
    if (/\b(?:adjusted|increased|updated|raised|new budget|now|recently|current|currently)\b/.test(content)) {
      score += 24;
    }
    if (/\b(?:adjusted|increased|updated|raised)\b[^.?\n]{0,120}\bbudget\b[^.?\n]{0,80}\$\s?\d/.test(content)) {
      score += 32;
    }
    if (/\b(?:original|previous|initial|old)\b/.test(content)) {
      score -= 8;
    }
  }

  if (plan.isTutoringGoalDuration) {
    if (isTutoringGoalDurationEvidenceText(content)) score += 42;
    if (/\b(?:twice weekly|tutoring sessions?|sessions?)\b/.test(content)) score += 18;
    if (/\b(?:march\s{1,8}20|june\s{1,8}1|80%|80\s{1,8}percent|math scores?)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:starting|goal|by|reach|improve)\b/.test(content)) score += 10;
  }

  if (plan.isSalary) {
    if (isSalaryEvidenceText(content)) score += 44;
    if (/\b(?:salary|earn|raise|compensation)\b/.test(content)) score += 18;
    if (/\b(?:cad|annually|annual|senior engineer|saint pierre manufacturing ltd|manufacturing)\b/.test(content)) {
      score += 14;
    }
    if (/\b(?:recent raise|raised to|updated|now|current|currently)\b/.test(content)) {
      score += 10;
    }
    if (plan.isSaintPierre) {
      if (/\bsaint pierre manufacturing ltd\b/.test(content)) score += 28;
      if (/\brecent raise\b|\braise to\b/.test(content)) score += 18;
    } else {
      if (/\bearn(?:s|ed)? approximately\b|\bannually\b/.test(content)) score += 24;
      if (/\brecent raise\b|\braise to\b/.test(content)) score -= 6;
    }
  }

  if (plan.isTrainingCost) {
    if (isTrainingCostEvidenceText(content)) score += 46;
    if (/\b(?:training|course|coursera|enrolled|enrolling)\b/.test(content)) {
      score += 20;
    }
    if (/\b(?:cost|costing|spending|investment|afford|fee|price)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:leadership training|12-week|starting february 5|via coursera)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:costs typically range|examples?|sample budget|budget allocation)\b/.test(content)) {
      score -= 24;
    }
  }

  if (plan.isPortfolioFeeTotal) {
    if (isPortfolioFeeEvidenceText(content, normalizedQuery)) score += 48;
    if (/\b(?:fee|fees|transaction fees?|subscription fees?)\b/.test(content)) {
      score += 18;
    }
    if (/\b(?:rebalancing|art fund acquisition|wealthfront subscription|wealthfront)\b/.test(content)) {
      score += 24;
    }
    if (/\b(?:vanguard|masterworks|tax-loss harvesting)\b/.test(content)) {
      score += 10;
    }
  }

  if (plan.isRetirementContribution) {
    if (isRetirementContributionEvidenceText(content)) score += 48;
    if (/\broth ira\b/.test(content)) score += 22;
    if (/\b(?:contribution|contributions|contribute|contributing)\b/.test(content)) score += 18;
    if (/\bmonthly\b/.test(content)) score += 16;
    if (/\b(?:increased|starting|current|currently|now|recently|latest)\b/.test(content)) {
      score += 18;
    }
  }

  if (plan.isConfidenceBoostTotal) {
    if (isConfidenceBoostEvidenceText(content, normalizedQuery)) score += 48;
    if (/\b(?:co-leading|co-hosting|co-leading or co-hosting|support group|writing circle)\b/.test(content)) {
      score += 20;
    }
    if (plan.isPatricia && /\bpatricia\b/.test(content)) {
      score += 20;
    }
    if (/\b(?:confidence boost|boost(?:ed)? (?:my|your)? confidence|boost in (?:my|your) confidence)\b/.test(content)) {
      score += 18;
    }
  }

  if (plan.isCoverage) {
    if (/\b(?:coverage|percentage|percent|accuracy|scor(?:e|ed|ing)|metric|progress)\b/.test(content)) {
      score += 12;
    }
    if (/\b(?:improved|reached|currently|current|latest|recently|as of|now)\b/.test(content)) {
      score += 8;
    }
    if (/\b(?:recently improved|improved to|updated to|latest|most recent|now)\b/.test(content)) {
      score += 10;
    }
    if (plan.isApiIntegration) {
      if (/\bapi integration\b/.test(content)) score += 45;
      if (/\bcore modules?\b/.test(content)) score -= 24;
    }
    if (plan.isTestCoverage) {
      if (/\b(?:unit )?test coverage\b/.test(content)) score += 24;
      if (/\bcoverage on core modules?\b/.test(content)) score -= 16;
    }
    if (plan.isQuizOrScore && /\b(?:quiz|practice test|test score|scor(?:e|ed|ing))\b/.test(content)) {
      score += 16;
    }
    if (plan.isInduction) {
      if (/\b(?:induction|number theory|discrete math|proofs?|inequalit(?:y|ies)|divisibility)\b/.test(content)) {
        score += 12;
      }
      if (/\b(?:practice test|quiz score|score increased|increased to)\b/.test(content)) {
        score += 10;
      }
    }
    if (plan.isLatestRecent && /\b(?:increased to|improved to|score increased|latest|most recent|recently)\b/.test(content)) {
      score += 12;
    }
  }

  if (plan.isWordCount) {
    if (/\b(?:word count|words?|editing challenge|writing progress|filler words|clarity)\b/.test(content)) {
      score += 16;
    }
    if (/\b(?:increased|adjusted|starting|started|completed|from|to)\b/.test(content)) {
      score += 8;
    }
  }

  score += countFocusedTermOverlap(content, normalizedQuery) * 2;
  if (
    // oxlint-disable-next-line anti-slop/no-runtime-typeof
    typeof item.score === "number" &&
    Number.isFinite(item.score) &&
    !plan.isCoverage
  ) {
    score += Math.min(5, Math.max(0, item.score / 20));
  }
  return score;
}


function newIsTargetedFactEvidence(content: string, plan: TargetedFactQueryPlan): boolean {
  const normalizedContent = content.toLowerCase();
  const normalizedQuery = plan.normalizedQuery;
  if (plan.isAddress) {
    return isAddressEvidenceText(content, normalizedQuery);
  }

  if (plan.isCacheTtl) {
    return isCacheTtlEvidenceText(normalizedContent);
  }

  if (plan.isGameCachingAuthenticationToolCount) {
    return isGameCachingAuthenticationToolCountEvidenceText(normalizedContent);
  }

  if (plan.isGeometryTypeCount) {
    return isGeometryTypeCountEvidenceText(normalizedContent);
  }

  if (plan.isBitcoinInvestmentPlatform) {
    return isBitcoinInvestmentPlatformEvidenceText(normalizedContent);
  }

  if (plan.isCryptoFeeTotal) {
    return isCryptoFeeEvidenceText(normalizedContent);
  }

  if (plan.isPopulationGrowthRate) {
    return isPopulationGrowthRateEvidenceText(normalizedContent);
  }

  const hasNumericFact = hasMoneyOrPercent(content) ||
    hasWritingNumericFact(content) ||
    hasProjectDurationFact(content) ||
    hasTutoringGoalDurationFact(content) ||
    hasSalaryFact(content) ||
    hasCacheTtlFact(content) ||
    hasPopulationGrowthRateFact(content) ||
    /\b(?:distribution|allocation|shift|shifting|spreadsheet|excel|one-time|recurring)\b/.test(
      normalizedContent,
    );
  if (!hasNumericFact) {
    return false;
  }

  if (plan.isHolidayGifts) {
    return /\bholiday\b.*\bgifts?\b|\bgifts?\b.*\bholiday\b/.test(
      normalizedContent,
    ) && /\bbudget\b/.test(normalizedContent);
  }

  if (plan.isEmergencyFund) {
    return /\bemergency fund\b/.test(normalizedContent) &&
      /\b(?:saved|reached|goal|fund|percent|%)\b/.test(normalizedContent);
  }

  if (plan.isFinancialGoals) {
    return /\b(?:budget|fund|savings?|allocation|goal|goals|expenses?|distribution|shift|shifting)\b/.test(
      normalizedContent,
    );
  }

  if (plan.isBakingPurchaseTotal) {
    return isBakingPurchaseTotalEvidenceText(normalizedContent);
  }

  if (plan.isTripEquipmentSavingsTotal) {
    return isTripEquipmentSavingsEvidenceText(normalizedContent);
  }

  if (plan.isMvpDeadlineRemaining) {
    return isMvpDeadlineEvidenceText(normalizedContent);
  }

  if (plan.isPurchaseBudget) {
    return isPurchaseBudgetEvidenceText(normalizedContent);
  }

  if (plan.isTutoringGoalDuration) {
    return isTutoringGoalDurationEvidenceText(normalizedContent);
  }

  if (plan.isSalary) {
    return isSalaryEvidenceText(normalizedContent);
  }

  if (plan.isTrainingCost) {
    return isTrainingCostEvidenceText(normalizedContent);
  }

  if (plan.isPortfolioFeeTotal) {
    return isPortfolioFeeEvidenceText(normalizedContent, normalizedQuery);
  }

  if (plan.isRetirementContribution) {
    return isRetirementContributionEvidenceText(normalizedContent);
  }

  if (plan.isConfidenceBoostTotal) {
    return isConfidenceBoostEvidenceText(normalizedContent, normalizedQuery);
  }

  if (plan.isCoverage) {
    return /\b(?:coverage|percentage|percent|accuracy|scor(?:e|ed|ing)|metric|progress)\b/.test(
      normalizedContent,
    );
  }

  if (plan.isWordCount) {
    return /\b(?:word count|words?|editing challenge|writing progress|filler words|clarity)\b/.test(
      normalizedContent,
    ) && hasWritingNumericFact(content);
  }

  if (plan.isDailyWork) {
    return /\b(?:march\s{1,8}1|march\s{1,8}15|two weeks?|14\s{1,8}days?|daily work|detection pipeline|ready for testing|project deadline|mvp|started coding|start(?:ed)? development|may\s{1,8}1|june\s{1,8}12|6 weeks?|six weeks?)\b/.test(
      normalizedContent,
    );
  }

  if (plan.isTfIdf) {
    return /\b(?:tf-?idf|content-based filtering|sprint\s{1,8}2|beta release|february\s{1,8}25|internal users?|internal testing|early november|135\s{1,8}days?)\b/.test(
      normalizedContent,
    );
  }

  const overlap = countFocusedTermOverlap(normalizedContent, normalizedQuery);
  return overlap >= 1;
}


// ---------- driver ----------

const QUERIES = [
  "how much did I spend on the KitchenAid mixer and organic almond flour total",
  "what is my current monthly Roth IRA contribution amount",
  "what percent of the api integration test coverage did we reach",
  "how many days are left before the MVP development deadline on June 12 2024",
  "what is the Redis cache TTL setting for the diffusion features api",
];

const CONTENT_SNIPPETS = [
  "I finally reached my emergency fund goal of $12000 after saving monthly for two years.",
  "The redis cache ttl is configured at 7200 seconds for the diffusion features api response.",
  "We bought the KitchenAid stand mixer for $399 and organic almond flour for $25.",
  "My Roth IRA contribution increased to $475 monthly starting this quarter at Fidelity.",
  "API integration test coverage improved to 87 percent on the core modules last sprint.",
  "The MVP development deadline is June 12 2024 with the 6-week period starting May 1.",
  "Tutoring sessions are twice weekly starting March 20 toward the 80% math score goal.",
  "The holiday gift budget was set at $580 split with Courtney for the summer trip.",
  "Salary at Saint Pierre Manufacturing Ltd is approximately $95000 CAD annually now.",
  "Twice weekly writing circle sessions boosted my confidence by 40% since February.",
  "Geometry types include Euclidean hyperbolic and spherical with parallel lines.",
  "I invested $500 in Bitcoin on the Binance platform back on January 20.",
  "The word count goal increased from 30000 to 45000 words for the editing challenge.",
  "Game caching uses Redis 6.2 Phaser 3.55 Node.js Express.js JWT and Docker.",
  "Population growth model uses k=0.035 as the exponential growth rate constant.",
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

function runOld(items: EvidencePackItem[], query: string): [boolean[], number[]] {
  const verdicts: boolean[] = [];
  const scores: number[] = [];
  for (const item of items) {
    verdicts.push(isTargetedFactEvidence(item.content, query));
    scores.push(scoreTargetedFactEvidence(item, query));
  }
  return [verdicts, scores];
}

function runNew(items: EvidencePackItem[], query: string): [boolean[], number[]] {
  const plan = newPlanTargetedFactQuery(query);
  const verdicts: boolean[] = [];
  const scores: number[] = [];
  for (const item of items) {
    verdicts.push(newIsTargetedFactEvidence(item.content, plan));
    scores.push(newScoreTargetedFactEvidence(item, plan));
  }
  return [verdicts, scores];
}

function main(): void {
  const opts = parseArgs();
  const items = makeItems(opts.items);
  const query = QUERIES[0];

  let oldTotal = 0;
  let newTotal = 0;
  for (let rep = 0; rep < opts.reps; rep++) {
    const oldFirst = rep % 2 === 0;
    const q = QUERIES[rep % QUERIES.length];
    if (oldFirst) {
      let t0 = performance.now();
      const [ov, os] = runOld(items, q);
      oldTotal += performance.now() - t0;
      t0 = performance.now();
      const [nv, ns] = runNew(items, q);
      newTotal += performance.now() - t0;
      assertParity(ov, os, nv, ns, rep);
    } else {
      let t0 = performance.now();
      const [nv, ns] = runNew(items, q);
      newTotal += performance.now() - t0;
      t0 = performance.now();
      const [ov, os] = runOld(items, q);
      oldTotal += performance.now() - t0;
      assertParity(ov, os, nv, ns, rep);
    }
  }
  void query;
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
