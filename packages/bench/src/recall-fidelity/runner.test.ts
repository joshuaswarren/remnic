import assert from "node:assert/strict";
import test from "node:test";

import { runSwapReplayFidelityCli } from "./cli.js";
import {
  SWAP_REPLAY_FIDELITY_MODELS,
  buildSwapReplayAssertion,
  buildSwapReplayAssertions,
  diceOverlap,
  normalizeSwapModels,
  roundFidelityScore,
} from "./fidelity.js";
import {
  FROZEN_MEMORY_FIXTURE,
  FROZEN_MEMORY_FIXTURE_ID,
  FROZEN_MEMORY_FIXTURE_SHA256,
  type FrozenMemoryFixture,
  hashFrozenMemoryFixture,
  loadFrozenMemoryFixture,
} from "./frozen-fixture.js";
import { rankFrozenMemories, replayFixtureQueries } from "./ranker.js";

function cloneFixture(): FrozenMemoryFixture {
  // SAFETY: the JSON round-trip clones the committed fixture's own typed
  // shape; clones only feed mutation tests and are never re-pinned.
  return JSON.parse(JSON.stringify(FROZEN_MEMORY_FIXTURE)) as FrozenMemoryFixture;
}

test("frozen fixture hash matches the pin (freeze holds)", () => {
  assert.equal(hashFrozenMemoryFixture(FROZEN_MEMORY_FIXTURE), FROZEN_MEMORY_FIXTURE_SHA256);
  const loaded = loadFrozenMemoryFixture();
  assert.equal(loaded.fixtureId, FROZEN_MEMORY_FIXTURE_ID);
  assert.equal(loaded.memories.length, 12);
  assert.equal(loaded.queries.length, 8);
  for (const query of loaded.queries) {
    assert.equal(query.expectedIds.length > 0, true, `${query.id} must carry a frozen ranking`);
  }
});

test("loadFrozenMemoryFixture refuses a tampered fixture", () => {
  const tampered = cloneFixture();
  tampered.memories[0].body = "unexpected edit";
  assert.throws(() => loadFrozenMemoryFixture(tampered), /hash mismatch/);
});

test("ranker reproduces every frozen expected ranking", () => {
  for (const { query, rankedIds } of replayFixtureQueries(FROZEN_MEMORY_FIXTURE)) {
    assert.deepEqual(rankedIds, query.expectedIds, `query ${query.id} ranking drifted from the frozen fixture`);
  }
});

test("ranker is deterministic and tie-broken by id", () => {
  const first = replayFixtureQueries(FROZEN_MEMORY_FIXTURE).map((entry) => entry.rankedIds);
  const second = replayFixtureQueries(FROZEN_MEMORY_FIXTURE).map((entry) => entry.rankedIds);
  assert.deepEqual(first, second);
  const tied = rankFrozenMemories(FROZEN_MEMORY_FIXTURE, "zzz-unmatched-token zzz-other", 5);
  assert.deepEqual(tied, []);
});

test("both default swaps pass with a perfect score against the frozen fixture", () => {
  const assertions = buildSwapReplayAssertions(FROZEN_MEMORY_FIXTURE, [...SWAP_REPLAY_FIDELITY_MODELS]);
  assert.deepEqual(
    assertions.map((entry) => entry.swapModel),
    ["llama-3-8b", "qwen-2-7b"]
  );
  for (const assertion of assertions) {
    assert.equal(assertion.pass, true, `${assertion.swapModel} must match the frozen fixture`);
    assert.equal(assertion.score, 1);
    assert.equal(assertion.fixtureId, FROZEN_MEMORY_FIXTURE_ID);
    assert.equal(assertion.fixtureSha256, FROZEN_MEMORY_FIXTURE_SHA256);
    assert.equal(assertion.perQuery.length, 8);
    assert.equal(assertion.schemaVersion, 1);
    assert.equal(assertion.assertion, "remnic-recall-fidelity");
    for (const [index, entry] of assertion.perQuery.entries()) {
      const fixtureQuery = FROZEN_MEMORY_FIXTURE.queries[index];
      assert.equal(entry.queryId, fixtureQuery.id);
      assert.equal(entry.k, fixtureQuery.k);
      assert.deepEqual(entry.expectedIds, fixtureQuery.expectedIds);
      assert.deepEqual(
        entry.replayedIds,
        rankFrozenMemories(FROZEN_MEMORY_FIXTURE, fixtureQuery.text, fixtureQuery.k).map((ranked) => ranked.id)
      );
      assert.equal(entry.score, roundFidelityScore(diceOverlap(entry.replayedIds, entry.expectedIds)));
      assert.equal(entry.pass, entry.score >= assertion.threshold);
    }
  }
});

test("a drifted expected ranking fails the assertion with a sub-1 score", () => {
  const drifted = cloneFixture();
  drifted.queries[0].expectedIds = ["mem-012", "mem-010", "mem-008"];
  const assertion = buildSwapReplayAssertion(drifted, "llama-3-8b");
  assert.equal(assertion.pass, false);
  assert.ok(assertion.score < 1);
  assert.equal(assertion.perQuery[0].pass, false);
  assert.equal(
    assertion.perQuery[0].score,
    roundFidelityScore(diceOverlap(assertion.perQuery[0].replayedIds, assertion.perQuery[0].expectedIds))
  );
});

test("a relaxed threshold lets a partially-drifted fixture pass and reports the score", () => {
  const drifted = cloneFixture();
  // Keep one shared id so q01 still scores 1/3: the threshold applies to the
  // aggregate AND every per-query score, so 0.3 admits this drift while the
  // default threshold of 1 does not.
  drifted.queries[0].expectedIds = ["mem-003", "mem-012", "mem-010"];
  const strict = buildSwapReplayAssertion(drifted, "qwen-2-7b");
  const relaxed = buildSwapReplayAssertion(drifted, "qwen-2-7b", 0.3);
  assert.equal(strict.pass, false);
  assert.equal(strict.perQuery[0].pass, false);
  assert.equal(strict.perQuery[0].score, roundFidelityScore(1 / 3));
  assert.equal(strict.score, roundFidelityScore((7 + 1 / 3) / 8));
  assert.equal(relaxed.pass, true);
  assert.equal(relaxed.threshold, 0.3);
  assert.ok(relaxed.score >= 0.3 && relaxed.score < 1);
  assert.equal(relaxed.perQuery[0].pass, true);
});

test("diceOverlap handles disjoint, partial, and empty inputs", () => {
  assert.equal(diceOverlap(["a", "b"], ["c", "d"]), 0);
  assert.equal(diceOverlap(["a", "b", "c"], ["a", "b", "z"]), 4 / 6);
  assert.equal(diceOverlap([], []), 1);
  assert.equal(diceOverlap(["a"], ["a"]), 1);
  assert.equal(diceOverlap(["a", "a"], ["a"]), 1, "duplicate ids count once");
});

test("normalizeSwapModels defaults to both swaps and rejects unknown ids", () => {
  const defaulted = normalizeSwapModels(undefined);
  assert.equal(defaulted.kind, "ok");
  if (defaulted.kind === "ok") {
    assert.deepEqual(defaulted.models, ["llama-3-8b", "qwen-2-7b"]);
  }
  const single = normalizeSwapModels([" Llama-3-8B "]);
  assert.equal(single.kind, "ok");
  if (single.kind === "ok") assert.deepEqual(single.models, ["llama-3-8b"]);
  const unknown = normalizeSwapModels(["gpt-4"]);
  assert.equal(unknown.kind, "invalid");
  if (unknown.kind === "invalid") assert.match(unknown.message, /unknown swap model/);
  const duplicate = normalizeSwapModels(["llama-3-8b", "llama-3-8b"]);
  assert.equal(duplicate.kind, "invalid");
  if (duplicate.kind === "invalid") assert.match(duplicate.message, /duplicate/);
});

test("cli default run emits both machine-readable assertions and passes", () => {
  const result = runSwapReplayFidelityCli([]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.equal(result.assertions.length, 2);
  assert.deepEqual(
    result.assertions.map((entry) => entry.swapModel),
    ["llama-3-8b", "qwen-2-7b"]
  );
  for (const assertion of result.assertions) {
    assert.equal(assertion.pass, true);
    assert.equal(assertion.score, 1);
  }
  const serialized = JSON.stringify(result);
  assert.match(serialized, /"pass":true/);
  assert.match(serialized, /"score":1/);
});

test("cli --model selects one swap and --all-swaps cannot combine with it", () => {
  const single = runSwapReplayFidelityCli(["--model", "qwen-2-7b"]);
  assert.equal(single.exitCode, 0);
  assert.deepEqual(
    single.assertions.map((entry) => entry.swapModel),
    ["qwen-2-7b"]
  );

  const attached = runSwapReplayFidelityCli(["--model=llama-3-8b"]);
  assert.equal(attached.exitCode, 0);
  assert.deepEqual(
    attached.assertions.map((entry) => entry.swapModel),
    ["llama-3-8b"]
  );

  const combined = runSwapReplayFidelityCli(["--all-swaps", "--model", "llama-3-8b"]);
  assert.equal(combined.exitCode, 2);
  assert.equal(combined.ok, false);
  assert.equal(combined.assertions.length, 0);
  assert.match(combined.message, /cannot be combined/);
});

test("cli rejects unknown flags, unknown models, and bad thresholds with usage", () => {
  for (const argv of [
    ["--wat"],
    ["--model", "gpt-4"],
    ["--min-score", "1.5"],
    ["--min-score", "abc"],
    ["--min-score", " "],
    ["--model"],
  ]) {
    const result = runSwapReplayFidelityCli(argv);
    assert.equal(result.exitCode, 2, `expected usage rejection for ${JSON.stringify(argv)}`);
    assert.equal(result.ok, false);
    assert.match(result.message, /usage: remnic bench replay-fidelity/);
  }
});

test("cli --help and --json are handled without scoring", () => {
  const help = runSwapReplayFidelityCli(["--help"]);
  assert.equal(help.exitCode, 0);
  assert.equal(help.ok, true);
  assert.equal(help.assertions.length, 0);
  assert.match(help.message, /usage: remnic bench replay-fidelity/);

  const jsonFlag = runSwapReplayFidelityCli(["--json", "--all-swaps"]);
  assert.equal(jsonFlag.exitCode, 0);
  assert.equal(jsonFlag.assertions.length, 2);
});

test("cli is deterministic across repeated runs", () => {
  assert.equal(JSON.stringify(runSwapReplayFidelityCli([])), JSON.stringify(runSwapReplayFidelityCli([])));
});
