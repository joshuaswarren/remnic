import assert from "node:assert/strict";
import test from "node:test";
import {
  type AliasQuery,
  prepareAlias,
  prepareAliasQuery,
  scoreAliasMatch,
  scorePreparedAliasMatch,
} from "./entity-alias-score.js";
import type { EntityMentionIndex, EntityMentionIndexEntry } from "./entity-mention-index-state.js";
import { buildPreparedEntityAliases, candidateEntriesForQuery } from "./entity-prepared-aliases.js";
import { normalizeEntityText } from "./entity-schema.js";
import { legacyScoreAliasMatch } from "./testing/legacy-entity-alias-score.js";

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

test("ASCII fast-path normalization matches normalizeEntityText across all 128 ASCII characters", () => {
  for (let code = 0; code < 128; code += 1) {
    const ch = String.fromCharCode(code);
    for (const sample of [ch, `A${ch}B`, `${ch}${ch}Foo${ch}Bar${ch}`, `foo${ch}bar`]) {
      assert.equal(
        prepareAlias(sample).normalized,
        normalizeEntityText(sample),
        `normalization mismatch for code=0x${code.toString(16)} sample=${JSON.stringify(sample)}`
      );
      assert.equal(
        prepareAliasQuery(sample).normalized,
        normalizeEntityText(sample),
        `query normalization mismatch for code=0x${code.toString(16)} sample=${JSON.stringify(sample)}`
      );
    }
  }
});

test("prepared-alias scoring is identical to the pre-change algorithm across sweeps", () => {
  const queries = [
    "say more about ǰones",
    "Tell me about Alice",
    "who is person alice",
    "do I use R for stats",
    "did you see plan b yet",
    "person",
    "Team Sync notes",
    "érin?",
    "what about that x",
    "",
    "Alice Example Alice Example",
    "のaliceは元気ですか",
    "太郎について教えて",
    "철수가어디갔어",
    "foo foo bar",
    "a b c",
    "my project x",
    "foobar",
    "xa a a",
  ];
  const aliases = [
    "Alice Example",
    "Person",
    "person",
    "Person-A1",
    "R",
    "Plan B",
    "Team",
    "team sync",
    "",
    "  ",
    "Alice",
    "é x",
    "x",
    "Bob Alt1 Person",
    "ALICE  EXAMPLE!!",
    "example alice",
    "J̌ones Lab",
    "太郎",
    "철수",
    "foo foo",
    "a b",
    "project x",
    "foo",
    "a a",
  ];
  for (const query of queries) {
    const prepared = prepareAliasQuery(query);
    const handConstructed: AliasQuery = { normalized: prepared.normalized, tokens: prepared.tokens };
    for (const alias of aliases) {
      const preparedAlias = prepareAlias(alias);
      const expected = legacyScoreAliasMatch(prepared, alias);
      assert.equal(
        scorePreparedAliasMatch(prepared, preparedAlias),
        expected,
        `prepared score must equal legacy score for query=${JSON.stringify(query)} alias=${JSON.stringify(alias)}`
      );
      assert.equal(
        scorePreparedAliasMatch(handConstructed, preparedAlias),
        expected,
        `hand-constructed AliasQuery score must equal legacy score for query=${JSON.stringify(query)} alias=${JSON.stringify(alias)}`
      );
    }
  }
});

test("candidateEntriesForQuery never misses a positive-scoring entry and preserves ascending index order", () => {
  const makeEntry = (id: string, name: string, aliases: string[]): EntityMentionIndexEntry => ({
    canonicalId: id,
    name,
    type: "person",
    aliases,
    facts: [],
    timelineFacts: [],
    structuredSections: [],
    timeline: [],
    relationships: [],
    activity: [],
    factCount: 0,
    memorySnippets: [],
    nativeChunks: [],
  });
  const index: EntityMentionIndex = {
    version: 4,
    updatedAt: "2026-01-01T00:00:00Z",
    entities: [
      makeEntry("e-0", "Alice Example", ["alice", "alice alt1"]),
      makeEntry("e-1", "R", ["R"]),
      makeEntry("e-2", "J̌ones Lab", ["J̌ones"]),
      makeEntry("e-3", "Bob Builder", ["bob", "Person"]),
      makeEntry("e-4", "太郎", ["太郎"]),
      makeEntry("e-5", "Plan B", ["plan b"]),
      makeEntry("e-6", "Carol Tester", ["alice carol"]),
    ],
  };
  const table = buildPreparedEntityAliases(index);
  const queries = [
    "tell me about alice",
    "do I use R for stats",
    "say more about ǰones",
    "のaliceは",
    "太郎について",
    "did you see plan b yet",
    "nothing matching at all",
    "",
  ];
  for (const q of queries) {
    const aliasQuery = prepareAliasQuery(q);
    const brute = table.entries
      .map(({ entry, aliases }) => {
        let best = 0;
        for (const a of aliases) {
          best = Math.max(best, legacyScoreAliasMatch(aliasQuery, a.alias));
        }
        return best > 0 ? `${entry.canonicalId}:${best}` : null;
      })
      .filter((item): item is string => item !== null);
    const narrowed = candidateEntriesForQuery(table, aliasQuery)
      .map(({ entry, aliases }) => {
        let best = 0;
        for (const a of aliases) {
          best = Math.max(best, scorePreparedAliasMatch(aliasQuery, a));
        }
        return best > 0 ? `${entry.canonicalId}:${best}` : null;
      })
      .filter((item): item is string => item !== null);
    assert.deepEqual(narrowed, brute, `candidate narrowing mismatch for query=${JSON.stringify(q)}`);
  }
  assert.deepEqual([...(table.canonicalIdsByAlias.get("alice") ?? [])], ["e-0"]);
});
