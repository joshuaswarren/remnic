import assert from "node:assert/strict";
import test from "node:test";
import { rankEmbeddingCandidates } from "./embedding-candidates.js";
import { prepareEmbeddingCosine } from "./embedding-cosine.js";

test("batched cosine ranking matches a stable full sort across cutoffs and partial batches", () => {
  const entries = Object.fromEntries(Array.from({ length: 127 }, (_, i) => [
    `mem-${i}`, { path: `facts/${i}.md`, vector: [i % 13 - 6, i % 3, 1].slice(0, 1 + i % 3) },
  ]));
  const ids = Object.keys(entries);
  for (const query of [[1, 2], [-1, 1, 3], [0, 0]]) {
    const score = prepareEmbeddingCosine(query, new WeakMap());
    const sorted = ids.map((id) => ({ id, path: entries[id].path, score: score(entries[id].vector) }))
      .sort((a, b) => b.score - a.score);
    for (const limit of [0, 1, 3.5, 15, 63, 64, 127, Infinity, NaN]) {
      assert.deepEqual(rankEmbeddingCandidates(entries, ids, score, limit), sorted.slice(0, Math.max(1, limit)));
    }
  }
});

test("scoped ranking skips excluded vectors, drops nonfinite scores and keeps original paths on ties", () => {
  const entries = {
    outside: { path: "namespaces/ab/other.md", vector: [1, 0] },
    private: { path: "namespaces/a/skip/private.md", vector: [1, 0] },
    overflow: { path: "namespaces/a/overflow.md", vector: [Number.MAX_VALUE, 0] },
    first: { path: ".\\namespaces\\a\\first.md", vector: [3, 4] },
    second: { path: "namespaces/a/second.md", vector: [3, 4] },
    third: { path: "namespaces/a/third.md", vector: [3, 4] },
  };
  const norms = new WeakMap<readonly number[], number>();
  const score = prepareEmbeddingCosine([2, 0], norms);
  const hits = rankEmbeddingCandidates(entries, Object.keys(entries), score, 1, "namespaces/a/", ["namespaces/a/skip/"]);
  assert.deepEqual(hits, [{ id: "first", path: entries.first.path, score: 0.6 }]);
  assert.equal(norms.has(entries.outside.vector), false);
  assert.equal(norms.has(entries.private.vector), false);
});
