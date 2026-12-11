import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "../config.js";
import { QmdClient } from "../qmd.js";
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
      const searchCalls: unknown[][] = [];
      const hybridCalls: unknown[][] = [];
      const fanoutCalls: Array<{
        query: string;
        namespaces: string[] | undefined;
        maxResults: number | undefined;
        mode: "search" | "hybrid" | "bm25" | "vector" | undefined;
      }> = [];
      const qmd = new QmdClient("synthetic", 4);
      // §21: doubles keep the production signatures and pin forwarded args.
      qmd.search = async (query, collection, maxResults, options, execution) => {
        searchCalls.push([query, collection, maxResults, options, execution]);
        return [hit];
      };
      qmd.hybridSearch = async (query, collection, maxResults, execution) => {
        hybridCalls.push([query, collection, maxResults, execution]);
        return [];
      };
      const deps: Partial<RecallSearchPipelineDeps> = {
        config: parseConfig({ memoryDir: "synthetic-memory-root", qmdSearchStrategy: strategy, searchBackend: "qmd" }),
        namespaceFromPath: () => "default",
        qmd,
        searchAcrossNamespaces: async ({ query, namespaces, maxResults, mode }) => {
          fanoutCalls.push({ query, namespaces, maxResults, mode });
          if (mode === "hybrid") {
            return [];
          }
          return [hit];
        },
      };
      // SAFETY: this test calls only the top-up method, which uses the stubbed dependencies.
      const coordinator = new RecallSearchPipelineCoordinator(deps as RecallSearchPipelineDeps);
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

      assert.deepEqual(results.map(({ docid }) => docid), [hit.docid]);
      const flat = !namespaced;
      assert.deepEqual(
        searchCalls.map(([query, collection, maxResults]) => [query, collection, maxResults]),
        flat ? [["synthetic canary", "synthetic", 4]] : [],
        "the flat-collection primary leg forwards query, collection and limit to qmd.search",
      );
      assert.deepEqual(
        hybridCalls.map(([query, collection, maxResults]) => [query, collection, maxResults]),
        flat && strategy === "hybrid" ? [["synthetic canary", "synthetic", 4]] : [],
        "the flat-collection hybrid top-up forwards the same args to qmd.hybridSearch",
      );
      assert.deepEqual(
        fanoutCalls,
        flat
          ? []
          : [
              { query: "synthetic canary", namespaces: ["default"], maxResults: 4, mode: "search" },
              ...(strategy === "hybrid"
                ? [{ query: "synthetic canary", namespaces: ["default"], maxResults: 4, mode: "hybrid" }]
                : []),
            ],
        "the namespaced fan-out runs a second hybrid leg only under the hybrid strategy",
      );
    });
  }
}
