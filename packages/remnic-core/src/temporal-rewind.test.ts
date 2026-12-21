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
import type { MemoryFile, MemoryFrontmatter } from "./types.js";
import type { StorageManager } from "./index.js";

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
