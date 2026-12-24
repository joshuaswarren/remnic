/**
 * The cold fallback when the cold QMD lookup stalls or is cancelled, and when a
 * requested namespace cannot be opened. `recall-cold-deadline.test.ts`
 * covers the same deadline for the query-aware step.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { RecallSearchPipelineCoordinator, type RecallSearchPipelineDeps } from "./orchestration/recall-search-pipeline.js";
import { Orchestrator } from "./orchestrator.js";
import type { SearchBackend, SearchDegradation } from "./search/port.js";
import { cleanupDir, makeLifecycleConfig, mkTempMemoryDir } from "./testing/orchestrator-lite.js";
import type { QmdSearchResult } from "./types.js";

type ColdLookup = RecallSearchPipelineDeps["fetchQmdMemoryResultsWithArtifactTopUp"];
type ColdLookupOptions = Parameters<ColdLookup>[3];

type ColdDeps = Pick<RecallSearchPipelineDeps, "config" | "qmd" | "namespaceFromPath" | "buildConfiguredQmdSearchOptions" |
  "fetchQmdMemoryResultsWithArtifactTopUp" | "searchQueryAwareFallback">;

const LATE_HIT: QmdSearchResult = { docid: "late", path: "/facts/late.md", snippet: "late", score: 1 };

/** A pipeline whose cold QMD lookup is `lookup`. It counts the query-aware searches that follow. */
function coldPipeline(lookup: (options: ColdLookupOptions) => Promise<QmdSearchResult[]>) {
  const calls = { queryAware: 0 };
  const fetchQmdMemoryResultsWithArtifactTopUp: ColdLookup = (_prompt, _limit, _hybridLimit, options) => lookup(options);
  const deps: ColdDeps = {
    config: makeLifecycleConfig("/nonexistent/remnic-cold-fallback", { qmdEnabled: true, qmdColdTierEnabled: true }),
    // SAFETY: the cold pipeline only calls qmd.isAvailable on this stub.
    qmd: { isAvailable: () => true } as SearchBackend,
    namespaceFromPath: () => "default",
    buildConfiguredQmdSearchOptions: () => undefined,
    fetchQmdMemoryResultsWithArtifactTopUp,
    searchQueryAwareFallback: async () => {
      calls.queryAware += 1;
      return [];
    },
  };
  // SAFETY: applyColdFallbackPipeline reads only the deps fields stubbed above; the rest of
  // RecallSearchPipelineDeps is not touched by these tests.
  const coordinator = new RecallSearchPipelineCoordinator(deps as RecallSearchPipelineDeps);
  const run = (options: {
    deadlineAtMs?: number;
    abortSignal?: AbortSignal;
    onDegradation?: (degradation: SearchDegradation) => void;
  }) =>
    coordinator.applyColdFallbackPipeline({
      prompt: "long term recall",
      recallNamespaces: ["default"],
      recallResultLimit: 5,
      recallMode: "full",
      ...options,
    });
  return { calls, run };
}

test("a cold QMD lookup that outlives the deadline is cancelled and reported once", async () => {
  const stalled = Promise.withResolvers<QmdSearchResult[]>();
  let lookup: ColdLookupOptions | undefined;
  const { calls, run } = coldPipeline((options) => {
    lookup = options;
    return stalled.promise;
  });
  const request = new AbortController();
  const reported: SearchDegradation[] = [];

  const results = await run({
    deadlineAtMs: Date.now() + 50,
    abortSignal: request.signal,
    onDegradation: (degradation) => reported.push(degradation),
  });

  assert.deepEqual(results, []);
  assert.equal(lookup?.abortSignal?.aborted, true, "the lookup is told to stop");
  assert.equal(request.signal.aborted, false, "the request itself is not cancelled");
  assert.equal(calls.queryAware, 0, "no further search starts after the deadline");
  assert.deepEqual(reported.map(({ code }) => code), ["deadline_exceeded"]);

  // The recall is already recorded, so what the abandoned lookup still says must not change it.
  lookup?.onDegradation?.({ backend: "qmd", code: "backend_unavailable", detail: "late" });
  stalled.resolve([LATE_HIT]);
  await stalled.promise;
  assert.equal(reported.length, 1, "a late report is dropped");
  assert.deepEqual(results, []);
});

test("a degradation observer that throws does not break a recall that ran out of time", async () => {
  const { run } = coldPipeline(() => Promise.withResolvers<QmdSearchResult[]>().promise);
  let observed = 0;
  const results = await run({
    deadlineAtMs: Date.now() + 50,
    onDegradation: () => {
      observed += 1;
      throw new Error("synthetic observer failure");
    },
  });
  assert.equal(observed > 0, true);
  assert.deepEqual(results, []);
});

test("a caller that disconnects during the cold QMD lookup stops the recall there", async () => {
  const started = Promise.withResolvers<void>();
  const { calls, run } = coldPipeline(({ abortSignal }) => {
    const { promise, reject } = Promise.withResolvers<QmdSearchResult[]>();
    abortSignal?.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
    started.resolve();
    return promise;
  });
  const request = new AbortController();
  const reported: SearchDegradation[] = [];

  const recall = run({
    deadlineAtMs: Date.now() + 30_000,
    abortSignal: request.signal,
    onDegradation: (degradation) => reported.push(degradation),
  });
  await started.promise;
  request.abort();

  await assert.rejects(recall, { name: "AbortError" });
  assert.equal(calls.queryAware, 0, "nobody waits for a second search");
  assert.deepEqual(reported, [], "a disconnect is not a backend problem");
});

test("a namespace that cannot be opened does not hide the others", async () => {
  const memoryDir = await mkTempMemoryDir("cold-fallback-namespaces");
  const orchestrator = new Orchestrator(makeLifecycleConfig(memoryDir, {
    namespacesEnabled: true,
    defaultNamespace: "default",
    sharedNamespace: "shared",
  }));
  try {
    const shared = await orchestrator.getStorage("shared");
    await shared.ensureDirectories();
    const { id } = await shared.writeMemory("fact", "The archive opens at nine.", { source: "test" });
    const memory = await shared.getMemoryById(id);
    assert.ok(memory);
    orchestrator["searchQueryAwareFallback"] = async () =>
      [{ docid: id, path: memory.path, snippet: memory.content, score: 0.9 }];
    const storageRouter = orchestrator["storageRouter"];
    const storageFor = storageRouter.storageFor.bind(storageRouter);
    storageRouter.storageFor = async (namespace) => {
      if (namespace === "broken") throw new Error("synthetic open failure");
      return storageFor(namespace);
    };

    const results = await orchestrator["applyColdFallbackPipeline"]({
      prompt: "when does the archive open",
      recallNamespaces: ["broken", "shared"],
      recallResultLimit: 5,
      recallMode: "full",
    });

    assert.deepEqual(results.map(({ path: file }) => file), [memory.path]);
  } finally {
    await orchestrator.destroy().catch(() => undefined);
    await cleanupDir(memoryDir);
  }
});
