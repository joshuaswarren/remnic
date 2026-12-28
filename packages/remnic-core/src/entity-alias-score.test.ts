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
