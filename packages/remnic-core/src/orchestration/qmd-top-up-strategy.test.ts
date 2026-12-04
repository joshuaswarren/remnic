import assert from "node:assert/strict";
import test from "node:test";

import type { QmdSearchResult } from "../types.js";
import {
  RecallSearchPipelineCoordinator,
  type RecallSearchPipelineDeps,
} from "./recall-search-pipeline.js";

const hit: QmdSearchResult = {
  docid: "synthetic",
  namespace: "default",
  path: "facts/synthetic.md",
  score: 1,
  snippet: "Synthetic canary",
};

for (const strategy of ["lex", "lex-vec", "hybrid"] as const) {
  for (const namespaced of [false, true]) {
    const route = namespaced ? "namespace fan-out" : "flat collection";
    test(`an underfilled ${route} honors the ${strategy} QMD strategy`, async () => {
      let hybridCalls = 0;
      const deps = {
        config: { qmdSearchStrategy: strategy, searchBackend: "qmd" },
        namespaceFromPath: () => "default",
        qmd: {
          search: async () => [hit],
          hybridSearch: async () => {
            hybridCalls += 1;
            return [];
          },
        },
        searchAcrossNamespaces: async ({ mode }: { mode?: string }) => {
          if (mode === "hybrid") {
            hybridCalls += 1;
            return [];
          }
          return [hit];
        },
      };
      // SAFETY: this test calls only the top-up method, which uses the stubbed dependencies.
      const coordinator = new RecallSearchPipelineCoordinator(deps as unknown as RecallSearchPipelineDeps);
      const results = await coordinator.fetchQmdMemoryResultsWithArtifactTopUp("synthetic canary", 4, 4, {
        namespacesEnabled: namespaced,
        recallNamespaces: ["default"],
        resolveNamespace: () => "default",
        collection: namespaced ? undefined : "synthetic",
        queryAwarePrefilter: {
          candidatePaths: null,
          temporalFromDate: null,
          matchedTags: [],
          expandedTags: [],
          combination: "none",
          filteredToFullSearch: false,
        },
      });

      assert.deepEqual(results.map(({ path }) => path), [hit.path]);
      assert.equal(hybridCalls, strategy === "hybrid" ? 1 : 0);
    });
  }
}
