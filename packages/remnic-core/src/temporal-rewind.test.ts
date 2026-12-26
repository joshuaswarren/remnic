import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";

import { isCreatedOnOrBefore, parseRewindTimestamp } from "./temporal-validity.js";
import { parseConfig } from "./config.js";
import { RecallSearchPipelineCoordinator, type RecallSearchPipelineDeps } from "./orchestration/recall-search-pipeline.js";
import { filterRecentScanMemories } from "./recall-state-view-anchors.js";
import { memorySearchThroughScope, type ScopedMemorySearchDeps } from "./access-memory-search-fanout.js";
import type { MemoryFile, MemoryFrontmatter, QmdSearchResult } from "./types.js";
import { Orchestrator } from "./orchestrator.js";
import { StorageManager } from "./storage.js";
import type {
  GraphRecallExpansionOptions,
  GraphRecallExpansionResult,
} from "./orchestration/graph-recall-coordinator.js";
import type { SearchBackend } from "./search/port.js";
import type { CapabilitySet } from "./capabilities.js";
import type { RecallResultPartition } from "./orchestration/recall-rerank-coordinator.js";

const ANCHOR = "2026-08-01T00:00:00.000Z";
const ANCHOR_MS = Date.parse(ANCHOR);

function fm(created: string, validAt?: string): MemoryFrontmatter {
  const frontmatter: MemoryFrontmatter = {
    id: "test-mem",
    category: "fact",
    created,
    updated: created,
    source: "test",
    confidence: 0.9,
    confidenceTier: "explicit",
    tags: [],
    status: "active",
  };
  if (validAt !== undefined) frontmatter.valid_at = validAt;
  return frontmatter;
}

function memory(memPath: string, created: string, validAt?: string): MemoryFile {
  return { path: memPath, content: memPath, frontmatter: fm(created, validAt) };
}

// ---------------------------------------------------------- pure helpers ---

test("isCreatedOnOrBefore admits at-or-before the anchor and drops after", () => {
  assert.equal(isCreatedOnOrBefore(fm("2026-07-31T23:59:59.999Z"), ANCHOR_MS), true);
  assert.equal(isCreatedOnOrBefore(fm(ANCHOR), ANCHOR_MS), true);
  assert.equal(isCreatedOnOrBefore(fm("2026-08-01T00:00:00.001Z"), ANCHOR_MS), false);
});

test("isCreatedOnOrBefore drops undated or corrupt-created memories", () => {
  // Fail-closed: a replay filter that keeps records it cannot date leaks
  // exactly what it exists to exclude.
  assert.equal(isCreatedOnOrBefore(fm("not-a-date"), ANCHOR_MS), false);
  assert.equal(isCreatedOnOrBefore(fm(""), ANCHOR_MS), false);
});

test("isCreatedOnOrBefore is a no-op on a non-finite anchor", () => {
  assert.equal(isCreatedOnOrBefore(fm("2027-01-01T00:00:00.000Z"), Number.NaN), true);
});

test("parseRewindTimestamp parses ISO and rejects malformed input", () => {
  assert.equal(parseRewindTimestamp(ANCHOR), ANCHOR_MS);
  assert.equal(
    parseRewindTimestamp("2026-08-01 12:30 UTC"),
    Date.parse("2026-08-01 12:30 UTC"),
  ); // any parseable form
  for (const raw of [undefined, null, "", "   ", "not-a-date"]) {
    assert.throws(() => parseRewindTimestamp(raw), RangeError, `raw=${String(raw)}`);
  }
});

// ------------------------------------------------ recall safety filter -----

function makeCoordinator(memoryDir: string): RecallSearchPipelineCoordinator {
  const config = parseConfig({
    openaiApiKey: "sk-test",
    memoryDir,
    workspaceDir: path.join(memoryDir, "workspace"),
    namespaces: true,
  });
  const createdByPath = new Map<string, string>([
    ["facts/old.md", "2026-07-01T00:00:00.000Z"],
    ["facts/new.md", "2026-08-15T00:00:00.000Z"],
    // Backdated fact: valid long before the anchor but written after it —
    // the case as_of_ts exists to catch (isValidAsOf alone would admit it).
    ["facts/backdated.md", "2026-08-15T00:00:00.000Z"],
  ]);
  // SAFETY: partial deps — the recall-safety filter path under test reads
  // only config and readQmdResultMemory; it consumes the preloaded
  // memoryByPath map, so no other dep is dereferenced.
  const deps = {
    config,
    readQmdResultMemory: async (
      resultPath: string,
      _fallbackStorage: StorageManager,
      _recallNamespaces: readonly string[],
      _preferredNamespace?: string,
    ) => {
      const created = createdByPath.get(resultPath);
      if (!created) return null;
      const validAt =
        resultPath === "facts/backdated.md" ? "2026-01-01T00:00:00.000Z" : undefined;
      return memory(resultPath, created, validAt);
    },
  } as RecallSearchPipelineDeps;
  return new RecallSearchPipelineCoordinator(deps);
}

test("recall safety filter drops memories created after the as_of_ts anchor", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-rewind-"));
  try {
    const coordinator = makeCoordinator(memoryDir);
    const results = ["facts/old.md", "facts/new.md", "facts/backdated.md"].map(
      (p) => ({ docid: `shared:${p}`, namespace: "shared", path: p, score: 1, snippet: p }),
    );

    const loaded = await coordinator.loadSearchResultMemoryMap(results, undefined, {
      recallNamespaces: ["shared"],
    });

    const unanchored = coordinator.filterSearchResultsByRecallSafety(results, loaded.memoryByPath);
    assert.equal(unanchored.length, 3, "no anchor keeps every active memory");

    const rewound = coordinator.filterSearchResultsByRecallSafety(results, loaded.memoryByPath, {
      asOfTsMs: ANCHOR_MS,
    });
    assert.deepEqual(
      rewound.map((r) => r.path),
      ["facts/old.md"],
      "memories created after the anchor — including a backdated-valid one — drop",
    );
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("recall safety composes as_of_ts with the asOf validity pin", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-rewind-"));
  try {
    const coordinator = makeCoordinator(memoryDir);
    const results = ["facts/old.md", "facts/backdated.md"].map(
      (p) => ({ docid: `shared:${p}`, namespace: "shared", path: p, score: 1, snippet: p }),
    );
    const loaded = await coordinator.loadSearchResultMemoryMap(results, undefined, {
      recallNamespaces: ["shared"],
    });
    // asOf alone admits the backdated fact (its valid_at predates the pin);
    // as_of_ts still drops it because its `created` postdates the anchor.
    const both = coordinator.filterSearchResultsByRecallSafety(results, loaded.memoryByPath, {
      asOfMs: Date.parse("2026-09-01T00:00:00.000Z"),
      asOfTsMs: ANCHOR_MS,
    });
    assert.deepEqual(both.map((r) => r.path), ["facts/old.md"]);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

// --------------------------------------------------------- recent scan -----

test("filterRecentScanMemories drops post-anchor memories under as_of_ts", () => {
  const kept = filterRecentScanMemories(
    [memory("a.md", "2026-07-01T00:00:00.000Z"), memory("b.md", "2026-09-01T00:00:00.000Z")],
    {
      stateViewActive: false,
      asOfMs: undefined,
      asOfTsMs: ANCHOR_MS,
      namespaceOf: () => "shared",
      isExcluded: () => false,
      supersessionOptions: { enabled: false, includeInRecall: false },
    },
  );
  assert.deepEqual(kept.map((m) => m.path), ["a.md"]);
});

// ------------------------------------------------------- memory_search -----

test("memory_search as_of_ts drops post-anchor hits and keeps count honest", async () => {
  const deps: ScopedMemorySearchDeps = {
    namespacesEnabled: false,
    defaultBudget: 10,
    memoryCollections: ["global"],
    isExcluded: () => false,
    filterPrivate: async (hits) => hits,
    authorizeFlatCorpus: () => undefined,
    authorizeNamespaces: async () => [],
    searchAcrossNamespaces: async () => [],
    searchGlobal: async () => [],
    search: async () => [
      { path: "facts/old.md", score: 1 },
      { path: "facts/new.md", score: 2 },
    ],
    memoryCreatedOnOrBefore: async (memoryPath) => memoryPath === "facts/old.md",
  };
  const out = await memorySearchThroughScope(deps, {
    query: "x",
    asOfTs: ANCHOR,
  });
  assert.deepEqual(out.results.map((r) => r.path), ["facts/old.md"]);
  assert.equal(out.count, 1);
});

test("memory_search without as_of_ts is unchanged; malformed anchor 400s", async () => {
  const deps: ScopedMemorySearchDeps = {
    namespacesEnabled: false,
    defaultBudget: 10,
    memoryCollections: ["global"],
    isExcluded: () => false,
    filterPrivate: async (hits) => hits,
    authorizeFlatCorpus: () => undefined,
    authorizeNamespaces: async () => [],
    searchAcrossNamespaces: async () => [],
    searchGlobal: async () => [],
    search: async () => [{ path: "facts/new.md", score: 1 }],
    memoryCreatedOnOrBefore: async () => true,
  };
  const out = await memorySearchThroughScope(deps, { query: "x" });
  assert.equal(out.count, 1);
  await assert.rejects(
    () => memorySearchThroughScope(deps, { query: "x", asOfTs: "not-a-date" }),
    /as_of_ts must be a parseable ISO 8601/,
  );
});


// ------------------------------------------------- cold fallback pipeline ---

type RecallFilterOptions = NonNullable<
  Parameters<RecallSearchPipelineDeps["filterSearchResultsForRecall"]>[2]
>;

test("cold fallback honors both the ingestion cutoff and current-only status", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-rewind-cold-"));
  try {
    const config = parseConfig({
      openaiApiKey: "sk-test",
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      namespaces: false,
      lifecyclePolicyEnabled: true,
      lifecycleFilterStaleEnabled: true,
      temporalSupersessionEnabled: true,
      temporalSupersessionIncludeInRecall: true,
    });
    const oldDate = "2026-07-01T00:00:00.000Z";
    const active = memory("facts/old.md", oldDate);
    const postAnchor = memory("facts/new.md", "2026-08-15T00:00:00.000Z");
    const archived = memory("facts/archived-status.md", oldDate);
    archived.frontmatter.status = "archived";
    const lifecycleArchived = memory("facts/archived-lifecycle.md", oldDate);
    lifecycleArchived.frontmatter.lifecycleState = "archived";
    const retired = memory("facts/retired.md", oldDate);
    retired.frontmatter.status = "superseded";
    const memoryByPath = new Map(
      [active, postAnchor, archived, lifecycleArchived, retired].map((entry) => [entry.path, entry] as const),
    );
    // SAFETY: partial deps — the recall-safety filter path under test reads
    // only config and readQmdResultMemory through the preloaded map.
    const filterDeps = {
      config,
      readQmdResultMemory: async (
        resultPath: string,
        _fallbackStorage: StorageManager,
        _recallNamespaces?: readonly string[],
        _preferredNamespace?: string,
      ) => {
        return memoryByPath.get(resultPath) ?? null;
      },
    } as RecallSearchPipelineDeps;
    const filterCoordinator = new RecallSearchPipelineCoordinator(filterDeps);
    const results: QmdSearchResult[] = [...memoryByPath.keys()].map((path, index) => ({
      docid: `d${index}`, path, score: 1, snippet: path,
    }));
    // SAFETY: partial deps — the cold pipeline under test exercises only the
    // query-aware fallback step and delegates filtering to the real safety
    // filter coordinator above.
    const partialDeps = {
      config,
      qmd: searchBackendReturning([], false),
      namespaceFromPath: (_p: string) => "default",
      searchQueryAwareFallback: async (_prompt: string, _limit: number) => results,
      filterSearchResultsForRecall: async (
        rs: QmdSearchResult[],
        preloaded?: Map<string, MemoryFile>,
        options?: RecallFilterOptions,
      ) => {
        const loaded = await filterCoordinator.loadSearchResultMemoryMap(
          rs,
          preloaded,
          options,
        );
        const filtered = filterCoordinator.filterSearchResultsByRecallSafety(
          rs,
          loaded.memoryByPath,
          { ...options, blockedPaths: new Set<string>() },
        );
        return { results: filtered, memoryByPath: loaded.memoryByPath };
      },
      boostSearchResults: async (rs: QmdSearchResult[], _recallNamespaces: string[]) => rs,
      recallRerankCoordinator: {
        applyPreferenceDriftStage: async (rs: QmdSearchResult[], _namespaces: string[]) => rs,
        diversifyRecallResultsWithHeadroom: (
          _sectionId: string,
          rs: QmdSearchResult[],
          _limit: number,
          _retrievalQuery?: string,
          _caps?: CapabilitySet,
          _stateViewActive?: boolean,
        ): RecallResultPartition => ({ appliedResults: rs, headroomResults: rs }),
      },
    } satisfies Partial<RecallSearchPipelineDeps>;
    // SAFETY: partial deps — the cold pipeline under test dereferences only
    // the members supplied above.
    const deps = partialDeps as RecallSearchPipelineDeps;
    const coordinator = new RecallSearchPipelineCoordinator(deps);

    const search: ColdFallbackOptions = {
      prompt: "x",
      recallNamespaces: ["default"],
      recallResultLimit: 5,
      recallMode: "full",
    };
    const unanchored = await coordinator.applyColdFallbackPipeline(search);
    assert.deepEqual(unanchored.map((r) => r.path).sort(), [...memoryByPath.keys()].sort());
    const rewound = await coordinator.applyColdFallbackPipeline({ ...search, asOfTsMs: ANCHOR_MS });
    assert.deepEqual(
      rewound.map((r) => r.path).sort(),
      [active.path, archived.path, lifecycleArchived.path, retired.path].sort(),
      "ingestion rewind rejects newer writes but does not itself exclude archived or retired evidence",
    );
    const current = await coordinator.applyColdFallbackPipeline({ ...search, needCurrentOnly: true });
    assert.deepEqual(current.map((r) => r.path).sort(), [active.path, postAnchor.path].sort());
    const currentRewound = await coordinator.applyColdFallbackPipeline({
      ...search,
      asOfTsMs: ANCHOR_MS,
      needCurrentOnly: true,
    });
    assert.deepEqual(currentRewound.map((r) => r.path), [active.path]);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

// ------------------------------------------- recallInternal call-site wiring ---

type ColdFallbackOptions = Parameters<
  RecallSearchPipelineCoordinator["applyColdFallbackPipeline"]
>[0];
type RecallFilterResult = Awaited<
  ReturnType<RecallSearchPipelineDeps["filterSearchResultsForRecall"]>
>;

interface RecallInternalCallSeams {
  expandResultsViaGraph(
    options: GraphRecallExpansionOptions,
  ): Promise<GraphRecallExpansionResult>;
  applyColdFallbackPipeline(options: ColdFallbackOptions): Promise<QmdSearchResult[]>;
  filterSearchResultsForRecall(
    results: QmdSearchResult[],
    preloadedMemoryMap?: Map<string, MemoryFile>,
    options?: RecallFilterOptions,
  ): Promise<RecallFilterResult>;
}

function searchBackendReturning(results: QmdSearchResult[], available = true): SearchBackend {
  return {
    async probe() {
      return true;
    },
    isAvailable() {
      return available;
    },
    debugStatus() {
      return "rewind-stub";
    },
    async search() {
      return results;
    },
    async searchGlobal() {
      return [];
    },
    async bm25Search() {
      return [];
    },
    async vectorSearch() {
      return [];
    },
    async hybridSearch() {
      return [];
    },
    async update() {},
    async updateCollection() {},
    async embed() {},
    async embedCollection() {},
    async ensureCollection() {
      return "present";
    },
  };
}

test("recall threads as_of_ts into graph expansion, recall-safety filter, and cold fallback", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-rewind-orchestrator-"));
  const storage = new StorageManager(memoryDir);
  await storage.ensureDirectories();
  await storage.writeMemory("fact", "alpha periscope fact about the harbour", { source: "test" });
  const seed = (await storage.readAllMemories())[0];
  assert.ok(seed);
  const config = parseConfig({
    openaiApiKey: "sk-test",
    memoryDir,
    workspaceDir: path.join(memoryDir, "workspace"),
    qmdEnabled: true,
    embeddingFallbackEnabled: false,
    identityContinuityEnabled: false,
    transcriptEnabled: false,
    hourlySummariesEnabled: false,
    namespacesEnabled: false,
    recallPlannerEnabled: false,
    graphRecallEnabled: true,
    multiGraphMemoryEnabled: true,
    initGateTimeoutMs: 1,
  });
  const orchestrator = new Orchestrator(config);
  orchestrator.qmd = searchBackendReturning([
    {
      docid: seed.frontmatter.id,
      path: seed.path,
      score: 0.9,
      snippet: seed.content,
    },
  ]);
  // SAFETY: Object.getPrototypeOf resolves the runtime prototype, which
  // carries the private cold-fallback and recall-filter seams this test
  // observes (not reachable through the public Orchestrator type).
  const proto: RecallInternalCallSeams = Object.getPrototypeOf(orchestrator);
  const originalGraph = proto.expandResultsViaGraph;
  const originalCold = proto.applyColdFallbackPipeline;
  const originalFilter = proto.filterSearchResultsForRecall;
  const graphOptions: GraphRecallExpansionOptions[] = [];
  const coldOptions: ColdFallbackOptions[] = [];
  const filterOptions: RecallFilterOptions[] = [];
  proto.expandResultsViaGraph = async (options: GraphRecallExpansionOptions) => {
    graphOptions.push(options);
    return originalGraph.call(orchestrator, options);
  };
  proto.applyColdFallbackPipeline = async (options: ColdFallbackOptions) => {
    coldOptions.push(options);
    return originalCold.call(orchestrator, options);
  };
  proto.filterSearchResultsForRecall = async (
    results: QmdSearchResult[],
    preloadedMemoryMap?: Map<string, MemoryFile>,
    options?: RecallFilterOptions,
  ) => {
    if (options) filterOptions.push(options);
    return originalFilter.call(orchestrator, results, preloadedMemoryMap, options);
  };
  try {
    await orchestrator.recall("alpha periscope", "agent:test", {
      mode: "graph_mode",
      asOfTs: ANCHOR,
    });
    assert.equal(graphOptions.length > 0, true, "graph expansion must run in graph_mode");
    assert.equal(
      graphOptions.every((options) => options.asOfTsMs === ANCHOR_MS),
      true,
      "every graph-expansion call must carry the rewind anchor",
    );
    assert.equal(
      coldOptions.length > 0,
      true,
      "cold fallback must run when hot retrieval yields no results",
    );
    assert.equal(
      coldOptions.every((options) => options.asOfTsMs === ANCHOR_MS),
      true,
      "every cold-fallback call must carry the rewind anchor",
    );
    assert.equal(
      filterOptions.length > 0 && filterOptions.every((options) => options.asOfTsMs === ANCHOR_MS),
      true,
      "every recall-safety filter call must carry the rewind anchor",
    );
  } finally {
    proto.expandResultsViaGraph = originalGraph;
    proto.applyColdFallbackPipeline = originalCold;
    proto.filterSearchResultsForRecall = originalFilter;
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
