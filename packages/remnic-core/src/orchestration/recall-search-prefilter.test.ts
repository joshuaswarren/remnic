import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "../config.js";
import { indexMemoriesBatchAsync } from "../temporal-index.js";
import { buildQueryAwarePrefilter } from "./recall-search-prefilter.js";

test("an inferred tag outside the read scope does not veto scoped search", async (t) => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-scoped-tag-"));
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  const otherPath = path.join(memoryDir, "other", "facts", "telescope.md");
  await indexMemoriesBatchAsync(memoryDir, [{
    path: otherPath,
    createdAt: "2026-03-09T00:00:00.000Z",
    tags: ["telescope"],
  }]);
  const deps = {
    config: parseConfig({ memoryDir, queryAwareIndexingEnabled: true }),
    scopeQueryAwarePaths: (paths: Set<string> | null, namespaces: string[]) =>
      paths && new Set([...paths].filter((file) => namespaces.includes(path.relative(memoryDir, file).split(path.sep)[0]))),
  };

  const explicit = await buildQueryAwarePrefilter(deps, "Find #telescope", ["self"]);
  assert.deepEqual(explicit.candidatePaths, new Set());
  const inScope = await buildQueryAwarePrefilter(deps, "Find the telescope", ["other"]);
  assert.deepEqual(inScope.candidatePaths, new Set([otherPath]));

  const inferred = await buildQueryAwarePrefilter(deps, "Find the telescope", ["self"]);
  assert.deepEqual(inferred.matchedTags, ["telescope"]);
  assert.equal(inferred.candidatePaths, null);
  assert.equal(inferred.filteredToFullSearch, true);
});
