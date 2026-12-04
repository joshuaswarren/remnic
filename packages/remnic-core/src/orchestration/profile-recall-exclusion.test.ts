import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import { filterRecallCandidates, isSearchExcludedPath } from "./generic-recall-paths.js";

test("generic recall keeps profile projections out without hiding same-named memories", () => {
  const memoryDir = resolve("synthetic-memory-root");
  const policy = { memoryDir, qmdCollection: "synthetic" };
  const names = [
    "profile.md",
    resolve(memoryDir, "namespaces", "orchard", "profile.md"),
    "qmd://synthetic/profile.md",
    "facts/profile.md",
    "namespaces/orchard/facts/profile.md",
  ];
  const candidates = names.map((path) => ({ path, docid: path, score: 1, snippet: "Synthetic canary" }));
  const results = filterRecallCandidates(candidates, {
    namespacesEnabled: false,
    recallNamespaces: [],
    resolveNamespace: () => "default",
    limit: names.length,
    pathPolicy: policy,
  });

  assert.deepEqual(results.map(({ path }) => path), names.slice(3));
  assert.equal(isSearchExcludedPath("profile.md", policy, "qmd"), false);
});
