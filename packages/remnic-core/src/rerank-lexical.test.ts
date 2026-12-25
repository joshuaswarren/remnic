import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
import { LEXICAL_RERANK_SNIPPET_CHARS, rerankLexical } from "./rerank-lexical.js";
import { applyRecallRerankProvider } from "./rerank-provider.js";
import type { QmdSearchResult } from "./types.js";

const pool = (...snippets: string[]) => snippets.map((snippet, i) => ({ id: `m${i}`, snippet }));

const localMustNotRun = {
  chatCompletion: async () => {
    throw new Error("the lexical provider must not call a model");
  },
};

function provider(results: QmdSearchResult[], query: string, maxCandidates = 20) {
  return applyRecallRerankProvider({
    provider: "lexical",
    query,
    results,
    local: localMustNotRun,
    timeoutMs: 2500,
    maxCandidates,
    cacheEnabled: true,
    cacheTtlMs: 60_000,
  });
}

const result = (path: string, snippet: string, namespace = "ns"): QmdSearchResult => ({
  docid: path,
  path,
  snippet,
  score: 0.5,
  namespace,
});

test("the word that tells candidates apart outranks the words they share", () => {
  const ids = rerankLexical("When did Dana paint the harbor mural?", pool(
    "Dana said the mural committee meets in June.",
    "Dana likes the mural downtown.",
    "Dana finished painting the harbor mural on 12 May.",
    "Dana asked about mural permits.",
  ));
  assert.equal(ids[0], "m2");
});

test("inflections meet", () => {
  const filler = "An unrelated note about lunch.";
  for (const [query, snippet] of [
    ["which races are planned", "The race is in May."],
    ["what did they study", "She studied geology."],
    ["who is running", "Ana will run on Sunday."],
    ["what does Ana need", "Ana needs a ladder."],
    ["any hiking plans", "They hiked the ridge."],
  ] as const) {
    assert.equal(rerankLexical(query, pool(filler, filler, snippet))[0], "m2", query);
  }
});

test("retrieval order survives when nothing separates the candidates", () => {
  assert.deepEqual(rerankLexical("quarterly budget", pool("alpha", "beta", "gamma")), ["m0", "m1", "m2"]);
  assert.deepEqual(rerankLexical("budget", pool("budget a", "budget b", "budget c")), ["m0", "m1", "m2"]);
  assert.deepEqual(rerankLexical("", pool("alpha", "beta")), ["m0", "m1"]);
  assert.deepEqual(rerankLexical("anything", []), []);
});

test("every candidate comes back exactly once, also with a repeated id", () => {
  const ids = rerankLexical("blue bicycle", [
    { id: "a", snippet: "red car" },
    { id: "b", snippet: "blue bicycle" },
    { id: "a", snippet: "blue" },
  ]);
  assert.deepEqual([...ids].sort(), ["a", "a", "b"]);
});

test("a repeated word does not beat a snippet that covers more of the query", () => {
  assert.equal(
    rerankLexical("sourdough starter feeding", pool("starter starter starter starter starter", "feeding the sourdough starter"))[0],
    "m1",
  );
});

test("text past the snippet bound is not read", () => {
  const buried = `${"filler ".repeat(LEXICAL_RERANK_SNIPPET_CHARS)}zebra`;
  assert.deepEqual(rerankLexical("zebra", pool("nothing here", buried)), ["m0", "m1"]);
});

test("provider: reorders, carries the rank into effectiveScore, and keeps the raw score", async () => {
  const before = [result("a.md", "lunch menu"), result("b.md", "the boiler service costs 380 euros"), result("c.md", "gym hours")];
  const after = await provider(before, "boiler service cost");
  assert.deepEqual(after.map((r) => r.path), ["b.md", "a.md", "c.md"]);
  assert.deepEqual(after.map((r) => r.effectiveScore), [1, 2 / 3, 1 / 3]);
  assert.deepEqual(after.map((r) => r.score), [0.5, 0.5, 0.5]);
  assert.equal(before[0]!.effectiveScore, undefined);
});

test("provider: same path in two namespaces stays two results, and the cap leaves the tail in place", async () => {
  const twins = [result("a.md", "gym hours", "one"), result("a.md", "boiler cost", "two")];
  assert.deepEqual((await provider(twins, "boiler cost")).map((r) => r.namespace), ["two", "one"]);
  const capped = await provider([result("a.md", "x"), result("b.md", "y"), result("c.md", "boiler cost")], "boiler cost", 2);
  assert.deepEqual(capped.map((r) => r.path), ["a.md", "b.md", "c.md"]);
});

test("config: lexical is accepted, and the default and unknown values stay local", () => {
  assert.equal(parseConfig({ rerankProvider: "lexical" }).rerankProvider, "lexical");
  assert.equal(parseConfig({ rerankProvider: "cloud" }).rerankProvider, "cloud");
  assert.equal(parseConfig({}).rerankProvider, "local");
  assert.equal(parseConfig({ rerankProvider: "bogus" }).rerankProvider, "local");
});

test("cost stays far inside a recall budget at the largest bounded input", () => {
  const snippet = "the harbor mural painting committee meets about permits and paint ".repeat(40);
  const candidates = pool(...Array.from({ length: 50 }, (_, i) => `${snippet} item ${i}`));
  rerankLexical("When did Dana paint the harbor mural?", candidates);
  const samples = Array.from({ length: 20 }, () => {
    const start = performance.now();
    rerankLexical("When did Dana paint the harbor mural?", candidates);
    return performance.now() - start;
  }).sort((a, b) => a - b);
  // The median, against a bound far above it: this guards the algorithm's shape, not the machine.
  assert.ok(samples[10]! < 250, `median ${samples[10]!.toFixed(1)} ms`);
});
