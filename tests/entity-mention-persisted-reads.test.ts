/**
 * remnic#3752: the persisted entity mention index (state/entity-mention-index.json)
 * must not be decoded whole on every recall or rebuild.
 *
 * On the incident host the file is 30.5 MB with characters above U+00FF, so each
 * whole-file decode is a 58.2 MiB two-byte V8 string, and each whole-array
 * JSON.stringify of its entities is another 45.4 MiB. A rebuild plus concurrent
 * recalls held five and three of those at once - the exact block sizes caught
 * in the daemon's mapping table during recall enrichment.
 */
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { parseConfig } from "@remnic/core/config";
import { buildEntityRecallSection } from "@remnic/core/entity-retrieval";
import { StorageManager } from "@remnic/core/storage";
import type { PluginConfig } from "@remnic/core/types";
import {
  dropEntityMentionIndexCache,
  persistedMentionIndexCachedFilesForTest,
  readPersistedEntityMentionIndex,
  resetEntityMentionIndexMemoryForTest,
  setPersistedMentionIndexReadObserverForTest,
  settleEntityMentionIndex,
} from "../packages/remnic-core/src/entity-mention-index-cache.js";

async function buildHarness(prefix: string) {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), `${prefix}-memory-`));
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), `${prefix}-workspace-`));
  const config = parseConfig({
    openaiApiKey: "sk-test",
    memoryDir,
    workspaceDir,
    qmdEnabled: false,
    sharedContextEnabled: false,
    hourlySummariesEnabled: false,
    transcriptEnabled: true,
    nativeKnowledge: {
      enabled: false,
      includeFiles: [],
      maxChunkChars: 400,
      maxResults: 5,
      maxChars: 1600,
      stateDir: "state/native-knowledge",
      obsidianVaults: [],
    },
  });
  const storage = new StorageManager(memoryDir, config.entitySchemas);
  await storage.ensureDirectories();
  return { memoryDir, workspaceDir, config, storage };
}

async function recall(config: PluginConfig, storage: StorageManager, query: string) {
  return buildEntityRecallSection({
    config,
    storage,
    query,
    recentTurns: 6,
    maxHints: 2,
    maxSupportingFacts: 6,
    maxRelatedEntities: 3,
    maxChars: 2400,
    transcriptEntries: [],
  });
}

async function removeHarness(memoryDir: string, workspaceDir: string) {
  setPersistedMentionIndexReadObserverForTest(undefined);
  await settleEntityMentionIndex().catch(() => undefined);
  await Promise.all([
    rm(memoryDir, { recursive: true, force: true, maxRetries: 5 }),
    rm(workspaceDir, { recursive: true, force: true, maxRetries: 5 }),
  ]);
}

function countPersistedReads(memoryDir: string) {
  const target = path.join(path.resolve(memoryDir), "state", "entity-mention-index.json");
  let reads = 0;
  setPersistedMentionIndexReadObserverForTest((file) => {
    if (path.resolve(file) === target) reads += 1;
  });
  return { reads: () => reads };
}

async function seed(storage: StorageManager): Promise<void> {
  const canonical = await storage.writeEntity("Cedar Lattice", "project", [
    "Cedar Lattice tracks harbor lights.",
  ]);
  // A character above U+00FF, like the incident file, so V8 decodes it two-byte.
  await storage.writeMemory("fact", "Cedar Lattice tracks harbor lights from the pier \u2013 nightly.", {
    entityRef: canonical,
  });
}

const QUERY = "what is the latest on cedar lattice harbor lights";

test("repeat and concurrent recalls read the persisted mention index at most once (#3752)", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-3752-reads");
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();
    const counter = countPersistedReads(memoryDir);

    await Promise.all(Array.from({ length: 5 }, () => recall(config, storage, QUERY)));
    for (let i = 0; i < 3; i += 1) await recall(config, storage, QUERY);

    assert.ok(
      counter.reads() <= 1,
      `unchanged store: expected at most one whole-file read, saw ${counter.reads()}`,
    );
  } finally {
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("an unchanged rebuild neither re-reads nor rewrites the persisted mention index (#3752)", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-3752-rebuild");
  const file = path.join(memoryDir, "state", "entity-mention-index.json");
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();
    await recall(config, storage, QUERY);
    const before = await stat(file);
    const counter = countPersistedReads(memoryDir);

    // A memory that names no entity moves the mention epoch, so the next
    // recall schedules a rebuild whose entities come out unchanged.
    await storage.writeMemory("fact", "The tide tables arrive every Tuesday.", {});
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();

    const after = await stat(file);
    assert.equal(counter.reads(), 0, `unchanged rebuild read the persisted index ${counter.reads()} time(s)`);
    assert.equal(after.mtimeMs, before.mtimeMs, "unchanged rebuild rewrote the persisted index");
  } finally {
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("the persisted mention index stays JSON.stringify(index, null, 2) plus a newline (#3752)", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-3752-format");
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();
    const raw = await readFile(path.join(memoryDir, "state", "entity-mention-index.json"), "utf-8");
    const parsed: { entities?: unknown[] } = JSON.parse(raw);
    assert.ok((parsed.entities?.length ?? 0) > 0, "fixture should persist at least one entity");
    assert.equal(raw, JSON.stringify(parsed, null, 2) + "\n");
  } finally {
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("an index invalidated during its load does not short-circuit the recall (#3752 review)", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-3752-recheck");
  const originalReadAllEntityFiles = storage.readAllEntityFiles.bind(storage);
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();
    let invalidated = false;
    setPersistedMentionIndexReadObserverForTest(() => {
      if (invalidated) return;
      invalidated = true;
      dropEntityMentionIndexCache();
    });
    let entityScans = 0;
    storage.readAllEntityFiles = async (...args) => {
      entityScans += 1;
      return originalReadAllEntityFiles(...args);
    };

    // Move the mention epoch so no warm slot can serve the absence check and
    // the recall takes the persisted-load path under test (#3529).
    await storage.writeMemory("fact", "The tide tables arrive every Tuesday.", {});

    // Names no entity, so a usable persisted index would answer "absent" without a scan.
    await recall(config, storage, "what should I pack for the weekend");

    assert.equal(invalidated, true, "the persisted index load should have started");
    assert.ok(entityScans > 0, "an index invalidated mid-load was used for the negative shortcut");
  } finally {
    storage.readAllEntityFiles = originalReadAllEntityFiles;
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("cached persisted indexes stay bounded across many storage roots (#3752 review)", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "remnic-3752-bound-"));
  const parse = (raw: string): { root: number } | null => JSON.parse(raw);
  const summarize = () => ({ digest: "d", key: "k" });
  try {
    const roots: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const root = path.join(base, `root-${i}`);
      await mkdir(path.join(root, "state"), { recursive: true });
      await writeFile(path.join(root, "state", "entity-mention-index.json"), JSON.stringify({ root: i }));
      roots.push(root);
    }
    for (const root of roots) await readPersistedEntityMentionIndex(root, parse, summarize);
    assert.ok(
      persistedMentionIndexCachedFilesForTest().length < roots.length,
      `every root stayed resident: ${persistedMentionIndexCachedFilesForTest().length}`,
    );

    const counter = countPersistedReads(roots[0]!);
    const again = await readPersistedEntityMentionIndex(roots[0]!, parse, summarize);
    assert.equal(again?.index.root, 0);
    assert.equal(counter.reads(), 1, "the oldest root should have been evicted and re-read");
  } finally {
    setPersistedMentionIndexReadObserverForTest(undefined);
    dropEntityMentionIndexCache();
    await rm(base, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a daemon restart serves a fresh persisted mention index without a corpus rescan", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-restart-serve");
  try {
    await seed(storage);
    const warm = await recall(config, storage, QUERY);
    assert.ok(warm !== null, "fixture recall should surface the seeded entity");
    await settleEntityMentionIndex();

    // A process restart clears every in-memory slot and parsed-file entry but
    // leaves the persisted index and the version sentinel logs on disk. With
    // no writes since the publish, the persisted index is still current, so
    // the first recall of the new process must not pay a full corpus scan.
    resetEntityMentionIndexMemoryForTest();
    const restartedStorage = new StorageManager(memoryDir, config.entitySchemas);

    let entityScans = 0;
    let memoryScans = 0;
    const originalReadAllEntityFiles = restartedStorage.readAllEntityFiles.bind(restartedStorage);
    const originalReadAllMemories = restartedStorage.readAllMemories.bind(restartedStorage);
    restartedStorage.readAllEntityFiles = async (...args) => {
      entityScans += 1;
      return originalReadAllEntityFiles(...args);
    };
    restartedStorage.readAllMemories = async (...args) => {
      memoryScans += 1;
      return originalReadAllMemories(...args);
    };

    const cold = await recall(config, restartedStorage, QUERY);
    assert.equal(cold, warm, "the persisted index should produce the same section as the in-memory build");
    assert.equal(entityScans, 0, "first recall after a restart re-scanned every entity file");
    assert.equal(memoryScans, 0, "first recall after a restart re-scanned the memory corpus");
  } finally {
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("a persisted index stale at restart still rebuilds from the corpus", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-restart-stale");
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();

    // A write after the publish moves the mention epoch, so the persisted
    // index no longer matches live identity at the next process start.
    await storage.writeMemory("fact", "The tide tables arrive every Tuesday.", {});
    resetEntityMentionIndexMemoryForTest();
    const restartedStorage = new StorageManager(memoryDir, config.entitySchemas);

    let entityScans = 0;
    const originalReadAllEntityFiles = restartedStorage.readAllEntityFiles.bind(restartedStorage);
    restartedStorage.readAllEntityFiles = async (...args) => {
      entityScans += 1;
      return originalReadAllEntityFiles(...args);
    };

    const cold = await recall(config, restartedStorage, QUERY);
    assert.ok(cold !== null, "a rebuilt index should still surface the seeded entity");
    assert.ok(entityScans > 0, "a stale persisted index must not be served as current");
  } finally {
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("a carried-snippet rebuild never stamps a cold-servable sidecar", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-restart-carried");
  let releaseMemories: () => void = () => {};
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();

    // Memory corpus drifts, then an entity write bumps the mutation version:
    // the next warm recall takes the entity-only rebuild path and carries the
    // previous index's snippets rather than rescanning the corpus, so the
    // index it publishes cannot claim the post-write mention identity.
    await storage.writeMemory("fact", "The tide tables arrive every Tuesday.", {});
    await storage.writeEntity("Fern Relay", "project", ["Fern Relay watches the fog line."]);

    // Hold the corpus reads the armed follow-up full rebuild needs, so the
    // disk state the carried rebuild published is what a restart would serve.
    const originalReadAllMemories = storage.readAllMemories.bind(storage);
    const gate = new Promise<void>((resolve) => {
      releaseMemories = resolve;
    });
    storage.readAllMemories = (...args: Parameters<typeof originalReadAllMemories>) =>
      gate.then(() => originalReadAllMemories(...args));

    await recall(config, storage, QUERY);

    resetEntityMentionIndexMemoryForTest();
    releaseMemories();
    const restartedStorage = new StorageManager(memoryDir, config.entitySchemas);

    let entityScans = 0;
    const originalReadAllEntityFiles = restartedStorage.readAllEntityFiles.bind(restartedStorage);
    restartedStorage.readAllEntityFiles = async (...args) => {
      entityScans += 1;
      return originalReadAllEntityFiles(...args);
    };

    const cold = await recall(config, restartedStorage, QUERY);
    assert.ok(cold !== null, "a rebuilt index should still surface the seeded entity");
    assert.ok(
      entityScans > 0,
      "a carried build's index must not be served to a cold process claiming the current identity",
    );
  } finally {
    releaseMemories();
    await removeHarness(memoryDir, workspaceDir);
  }
});
