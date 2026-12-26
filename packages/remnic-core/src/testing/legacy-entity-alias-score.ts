import { tokenize, type AliasQuery } from "../entity-alias-score.js";
import { containsPhrase } from "../entity-retrieval-boundaries.js";
import { normalizeEntityText } from "../entity-schema.js";

const LEGACY_AFFIX_TOKENS = new Set<string>([
  "person", "people", "user", "users", "team", "teams",
  "project", "projects", "topic", "topics",
  "org", "orgs", "organization", "organizations", "company", "companies",
  "place", "places", "tool", "tools", "service", "services",
  "system", "systems", "agent", "agents", "bot", "bots",
]);

/** Pre-change scoring for tests and benchmarks, without the prepared-alias wrapper. */
export function legacyScoreAliasMatch(query: AliasQuery, alias: string): number {
  const normalizedAlias = normalizeEntityText(alias);
  if (!normalizedAlias) return 0;
  if (query.normalized === normalizedAlias) return 10;
  const aliasTokens = tokenize(normalizedAlias);
  if (
    containsPhrase(query.normalized, normalizedAlias)
    && (aliasTokens.length === 0 || aliasTokens.some((token) => !LEGACY_AFFIX_TOKENS.has(token)))
  ) {
    return 8 + Math.min(normalizedAlias.split(/\s+/).length, 3);
  }
  if (aliasTokens.length === 0) return 0;
  const overlap = aliasTokens.filter((token) => query.tokens.has(token)).length;
  if (overlap === 0) return 0;
  if (aliasTokens.length > 1) {
    const nonAffixOverlap = aliasTokens.filter(
      (token) => query.tokens.has(token) && !LEGACY_AFFIX_TOKENS.has(token),
    ).length;
    if (nonAffixOverlap === 0) return 0;
  }
  return overlap;
}
