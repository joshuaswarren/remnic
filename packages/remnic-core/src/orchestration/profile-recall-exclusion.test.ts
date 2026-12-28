import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import {
  filterRecallCandidates,
  isGenericRecallExcludedPath,
  isSearchExcludedPath,
} from "./generic-recall-paths.js";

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

test("profile projection detection resolves relative roots and qmd collections", () => {
  // P1: a relative memory root plus a root-prefixed relative candidate is an
  // ordinary memory, not a projection (the walker emits root-prefixed paths).
  assert.equal(
    isGenericRecallExcludedPath("namespaces/facts/profile.md", { memoryDir: "namespaces" }, "filesystem"),
    false,
  );
  // P2: a qmd hit's leading collection segment is a collection name, not a
  // directory, so a collection named "namespaces" must not project every
  // profile.md it holds.
  assert.equal(
    isGenericRecallExcludedPath(
      "qmd://namespaces/facts/profile.md",
      { memoryDir: resolve("synthetic-memory-root"), qmdColdCollection: "namespaces" },
      "qmd",
    ),
    false,
  );
  // Stripped spellings keep their real leading directories: a hot hit whose
  // stripped form starts a real namespaces/ path stays excluded even when a
  // *different* collection is also named "namespaces".
  const root = resolve("synthetic-memory-root");
  assert.equal(
    isGenericRecallExcludedPath(
      "qmd://openclaw-engram/namespaces/orchard/profile.md",
      { memoryDir: root, qmdCollection: "openclaw-engram", qmdColdCollection: "namespaces" },
      "qmd",
    ),
    true,
  );
  // Controls: true projections stay excluded in both spellings.
  assert.equal(
    isGenericRecallExcludedPath(
      resolve(root, "namespaces", "orchard", "profile.md"),
      { memoryDir: root },
      "filesystem",
    ),
    true,
  );
  assert.equal(
    isGenericRecallExcludedPath("qmd://synthetic/namespaces/orchard/profile.md", {
      memoryDir: root,
      qmdCollection: "synthetic",
    }, "qmd"),
    true,
  );
});
