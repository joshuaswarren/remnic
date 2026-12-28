import assert from "node:assert/strict";
import test from "node:test";

import { memorySearchThroughScope, type ScopedMemorySearchDeps } from "./access-memory-search-fanout.js";

const hit = { path: "facts/canary.md", score: 0.9, snippet: "Synthetic canary" };

function searchDeps(namespacesEnabled: boolean): ScopedMemorySearchDeps {
  return {
    namespacesEnabled,
    defaultBudget: 10,
    memoryCollections: ["synthetic"],
    isExcluded: () => false,
    filterPrivate: async (results) => results.filter(({ path }) => path !== "facts/private.md"),
    authorizeFlatCorpus: () => {},
    authorizeNamespaces: async () => ["orchard", "signal"],
    searchAcrossNamespaces: async (params: { query: string; maxResults?: number }) => {
      assert.equal(params.query, "canary");
      return [
        { ...hit, namespace: "orchard" },
        { ...hit, path: "facts/second.md", namespace: "signal" },
        { ...hit, path: "facts/private.md", namespace: "signal" },
      ];
    },
    searchGlobal: async (query: string) => {
      assert.equal(query, "canary");
      return [hit];
    },
    search: async (query: string) => {
      assert.equal(query, "canary");
      return [hit];
    },
  };
}

test("memory search preserves each authorized result's namespace after filtering", async () => {
  const page = await memorySearchThroughScope(searchDeps(true), { query: "canary" });

  assert.deepEqual(page.results, [
    { ...hit, namespace: "orchard" },
    { ...hit, path: "facts/second.md", namespace: "signal" },
  ]);
  assert.equal(page.count, 2);
});

test("flat corpus search does not invent a namespace for an arbitrary collection", async () => {
  const page = await memorySearchThroughScope(searchDeps(false), {
    query: "canary",
    collection: "synthetic",
  });

  assert.deepEqual(page.results, [hit]);
});
