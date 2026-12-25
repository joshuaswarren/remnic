import assert from "node:assert/strict";
import test from "node:test";
import { prepareAliasQuery, scoreAliasMatch } from "./entity-alias-score.js";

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

test("a one-character alias has no tokens and no phrase bonus", () => {
  const query = prepareAliasQuery("tell me about a thing");
  assert.equal(scoreAliasMatch(query, "a"), 0);
});

test("the documented distinctive-token example still scores one", () => {
  const query = prepareAliasQuery("Tell me about Alice");
  assert.equal(scoreAliasMatch(query, "Alice Example"), 1);
});
