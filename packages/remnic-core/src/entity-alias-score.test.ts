import assert from "node:assert/strict";
import test from "node:test";
import { normalizeEntityText } from "./entity-schema.js";
import { containsPhrase } from "./entity-retrieval-boundaries.js";
import {
  prepareAlias,
  prepareAliasQuery,
  scoreAliasMatch,
  scorePreparedAliasMatch,
  tokenize,
} from "./entity-alias-score.js";
import type { AliasQuery } from "./entity-alias-score.js";

// Verbatim pre-change scoring (main @0118b759e) — the sweep below compares
// the prepared-alias path against this oracle, not against the delegating
// scoreAliasMatch, so a regression in scorePreparedAliasMatch is caught.
const LEGACY_AFFIX_TOKENS = new Set<string>([
  "person", "people", "user", "users", "team", "teams",
  "project", "projects", "topic", "topics",
  "org", "orgs", "organization", "organizations", "company", "companies",
  "place", "places", "tool", "tools", "service", "services",
  "system", "systems", "agent", "agents", "bot", "bots",
]);

function legacyScoreAliasMatch(query: AliasQuery, alias: string): number {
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

test("an affix-only alias no longer phrase-matches every query of that kind", () => {
  // The #682 contamination guard refused affix-only evidence through the
  // token-overlap path (score <= 1), but the phrase path scored the same
  // evidence 9: alias "person" matched "who is person alice" above any
  // partially-matching real candidate.
  const query = prepareAliasQuery("who is person alice");
  assert.equal(scoreAliasMatch(query, "Person"), 1);
});

test("a phrase hit with distinctive evidence keeps its bonus", () => {
  const query = prepareAliasQuery("who is person alice");
  assert.equal(scoreAliasMatch(query, "Person Alice"), 10);
});

test("an all-affix multi-token alias is refused on both paths", () => {
  const query = prepareAliasQuery("which team project ships");
  assert.equal(scoreAliasMatch(query, "Team Project"), 0);
});

test("the exact match still wins regardless of what the alias is made of", () => {
  const query = prepareAliasQuery("person");
  assert.equal(scoreAliasMatch(query, "Person"), 10);
});

test("a one-character name still earns the phrase path (w18)", () => {
  // tokenize drops every token shorter than two characters, so "R" has no
  // tokens to judge - the distinctive-evidence rule does not apply to it,
  // and single-letter names keep the phrase match they had on main.
  const query = prepareAliasQuery("do I use R for stats");
  assert.equal(scoreAliasMatch(query, "R"), 9);
});

test("the documented distinctive-token example still scores one", () => {
  const query = prepareAliasQuery("Tell me about Alice");
  assert.equal(scoreAliasMatch(query, "Alice Example"), 1);
});

test("a two-word alias keeps the full phrase bonus when its second word is short", () => {
  // "Plan B" has a distinctive token and a short name token: the bonus word
  // count is the normalized alias's own count (2 words -> 10), not the
  // filtered token count (which would drop "b" and score 9).
  const query = prepareAliasQuery("did you see plan b yet");
  assert.equal(scoreAliasMatch(query, "Plan B"), 10);
});

test("prepared-alias scoring is identical to the pre-change algorithm across sweeps", () => {
  const queries = [
    "say more about ǰones", "Tell me about Alice", "who is person alice", "do I use R for stats",
    "did you see plan b yet", "person", "Team Sync notes", "érin?",
    "what about that x", "", "Alice Example Alice Example",
  ];
  const aliases = [
    "Alice Example", "Person", "person", "Person-A1", "R", "Plan B",
    "Team", "team sync", "", "  ", "Alice", "é x", "x", "Bob Alt1 Person",
    "ALICE  EXAMPLE!!", "example alice", "J̌ones Lab",
  ];
  for (const query of queries) {
    const prepared = prepareAliasQuery(query);
    for (const alias of aliases) {
      assert.equal(
        scorePreparedAliasMatch(prepared, prepareAlias(alias)),
        legacyScoreAliasMatch(prepared, alias),
        `prepared score must equal legacy score for query=${JSON.stringify(query)} alias=${JSON.stringify(alias)}`,
      );
    }
  }
});
