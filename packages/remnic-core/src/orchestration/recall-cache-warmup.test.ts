import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { readCategoryMemories } from "../category-memory-view.js";
import { dominantCorpusLanguage } from "../cross-lingual-recall.js";
import { persistedMentionIndexCachedFilesForTest } from "../entity-mention-index-cache.js";
import { ENTITY_INDEX_VERSION } from "../entity-mention-index-state.js";
import { rebuildMemoryProjection } from "../maintenance/rebuild-memory-projection.js";
import { getMemoryProjectionPath } from "../memory-projection-store.js";
import { Orchestrator } from "../orchestrator.js";
import { readRecallRules } from "../semantic-rule-verifier.js";
import { StorageManager } from "../storage.js";
import { cleanupDir, eventually, makeLifecycleConfig, mkTempMemoryDir, sleep } from "../testing/orchestrator-lite.js";
import type { PluginConfig, RecallSectionConfig } from "../types.js";
import { loadIrcPreferences } from "./compounding-recall-sections.js";
import { warmRecallCaches } from "./recall-cache-warmup.js";

const PREFERENCE = "User prefers tabs over spaces in every editor.";
const NEVER_ABORTED = new AbortController().signal;

interface WarmupFixture {
  memoryDir: string;
  storage: StorageManager;
  deps: Parameters<typeof warmRecallCaches>[0];
  /** Corpus scans and single-file reads made through `storage` since the last reset. */
  reads: { corpus: number; files: number };
}

async function withStore(
  run: (fixture: WarmupFixture) => Promise<void>,
  options: { config?: Partial<PluginConfig>; sectionsOff?: string[]; hotCache?: boolean; ttlMs?: number } = {},
): Promise<void> {
  const memoryDir = await mkTempMemoryDir("recall-cache-warmup");
  try {
    StorageManager.setHotMemoriesCacheDefault(memoryDir, options.hotCache ?? true, options.ttlMs ?? 60_000);
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await storage.writeMemory("preference", PREFERENCE, { confidence: 0.95, source: "test" });
    await storage.writeMemory("rule", "Run the linter before each commit.", { source: "test" });
    await storage.writeMemory("procedure", "Deploy the worker: build, test, ship.", { source: "test" });
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });

    const reads = { corpus: 0, files: 0 };
    const readAllMemories = storage.readAllMemories.bind(storage);
    storage.readAllMemories = (readOptions) => {
      reads.corpus += 1;
      return readAllMemories(readOptions);
    };
    const readMemoryByPath = storage.readMemoryByPath.bind(storage);
    storage.readMemoryByPath = (filePath) => {
      reads.files += 1;
      return readMemoryByPath(filePath);
    };
    const deps: WarmupFixture["deps"] = {
      config: makeLifecycleConfig(memoryDir, { semanticRuleVerificationEnabled: true, ...options.config }),
      isRecallSectionEnabled: (sectionId: string, defaultEnabled = true) =>
        options.sectionsOff?.includes(sectionId) ? false : defaultEnabled,
      getRecallSectionNumber: (_sectionId: string, _key: keyof RecallSectionConfig) => undefined,
      storage,
    };
    await run({ memoryDir, storage, deps, reads });
  } finally {
    await cleanupDir(memoryDir);
  }
}

test("a warmed store answers the first recall's preferences, rules and procedures without reading memory files", async () => {
  await withStore(async ({ storage, deps, reads }) => {
    await warmRecallCaches(deps, storage, NEVER_ABORTED);
    assert.ok(reads.corpus > 0 && reads.files > 0, "the warm-up itself must do the reading");
    reads.corpus = 0;
    reads.files = 0;

    const preferences = await loadIrcPreferences(deps, [storage]);
    const rules = await readRecallRules(storage, false);
    const procedures = await readCategoryMemories(storage, "procedure");

    assert.equal(preferences?.length, 1);
    assert.deepEqual(rules.all.map((rule) => rule.content.trim()), ["Run the linter before each commit."]);
    assert.equal(procedures?.size, 1);
    assert.deepEqual(reads, { corpus: 0, files: 0 });
  });
});

test("warmed preferences outlive the hot-memories TTL, so a late first recall does not re-read the corpus", async () => {
  await withStore(
    async ({ storage, deps, reads }) => {
      await warmRecallCaches(deps, storage, NEVER_ABORTED);
      await sleep(20);
      reads.corpus = 0;
      assert.equal((await loadIrcPreferences(deps, [storage]))?.length, 1);
      assert.equal(reads.corpus, 0);
    },
    { ttlMs: 1 },
  );
});

test("writes after the warm-up still reach the next recall", async () => {
  await withStore(async ({ storage, deps }) => {
    await warmRecallCaches(deps, storage, NEVER_ABORTED);
    const [preference] = (await storage.readAllMemories()).filter((memory) => memory.frontmatter.category === "preference");
    assert.ok(preference);
    await storage.updateMemoryFrontmatter(preference.frontmatter.id, { status: "superseded" });
    await storage.writeMemory("rule", "Never force-push to main.", { source: "test" });

    assert.deepEqual(await loadIrcPreferences(deps, [storage]), []);
    assert.equal((await readRecallRules(storage, false)).all.length, 2);
  });
});

test("the first recall already has a corpus language after the warm-up", async () => {
  await withStore(async ({ storage, deps }) => {
    await warmRecallCaches(deps, storage, NEVER_ABORTED);
    assert.equal(await dominantCorpusLanguage(storage), "latn");
  });
});

test("the corpus language is sampled from the primary storage, where recall reads it", async () => {
  await withStore(async ({ storage, deps }) => {
    const primaryDir = await mkTempMemoryDir("recall-cache-warmup-primary");
    try {
      const primary = new StorageManager(primaryDir);
      await primary.ensureDirectories();
      await primary.writeMemory("fact", "The primary store is written in English.", { source: "test" });
      await warmRecallCaches({ ...deps, storage: primary }, storage, NEVER_ABORTED);
      // Without a sample this first call answers undefined and only starts one.
      assert.equal(await dominantCorpusLanguage(primary), "latn");
    } finally {
      await cleanupDir(primaryDir);
    }
  });
});

test("rules are not loaded under a secure-store key, where the rule search would not find them", async () => {
  await withStore(
    async ({ storage, deps, reads }) => {
      storage.hotCacheKeyId = () => "secure-store:key:1";
      await warmRecallCaches(deps, storage, NEVER_ABORTED);
      assert.deepEqual(reads, { corpus: 0, files: 0 });
    },
    { sectionsOff: ["preferences", "procedure-recall", "entity-retrieval"] },
  );
});

test("without a projection the procedure step makes no corpus read of its own", async () => {
  await withStore(
    async ({ memoryDir, storage, deps, reads }) => {
      await rm(getMemoryProjectionPath(memoryDir), { force: true });
      assert.equal(await readCategoryMemories(storage, "procedure"), null);
      await warmRecallCaches(deps, storage, NEVER_ABORTED);
      assert.equal(reads.corpus, 0);
    },
    { sectionsOff: ["preferences", "verified-rules", "instant-rules", "entity-retrieval"] },
  );
});

for (const namespacesEnabled of [false, true]) {
  test(`the saved entity index is ${namespacesEnabled ? "left alone with namespaces on" : "loaded"}`, async () => {
    await withStore(
      async ({ memoryDir, storage, deps }) => {
        const file = path.join(memoryDir, "state", "entity-mention-index.json");
        await writeFile(file, JSON.stringify({ version: ENTITY_INDEX_VERSION, updatedAt: "2026-01-01T00:00:00.000Z", entities: [] }));
        await warmRecallCaches(deps, storage, NEVER_ABORTED);
        assert.equal(persistedMentionIndexCachedFilesForTest().includes(file), !namespacesEnabled);
      },
      { config: { namespacesEnabled } },
    );
  });
}

test("disabled sections are not loaded", async () => {
  await withStore(
    async ({ storage, deps, reads }) => {
      await warmRecallCaches(deps, storage, NEVER_ABORTED);
      assert.deepEqual(reads, { corpus: 0, files: 0 });
    },
    { sectionsOff: ["preferences", "verified-rules", "instant-rules", "procedure-recall", "entity-retrieval"] },
  );
});

test("with the hot-memories cache off, nothing is read that recall could not reuse", async () => {
  await withStore(
    async ({ storage, deps, reads }) => {
      await warmRecallCaches(deps, storage, NEVER_ABORTED);
      assert.deepEqual(reads, { corpus: 0, files: 0 });
    },
    { hotCache: false },
  );
});

test("a failing step does not stop the later ones", async () => {
  await withStore(async ({ storage, deps, reads }) => {
    storage.readAllMemories = async () => {
      throw new Error("synthetic read failure");
    };
    await warmRecallCaches(deps, storage, NEVER_ABORTED);
    assert.ok(reads.files > 0, "rules must still load after preferences failed");
    assert.equal(await dominantCorpusLanguage(storage), "latn");
  });
});

test("an abort stops the warm-up before its next step", async () => {
  await withStore(async ({ storage, deps, reads }) => {
    const controller = new AbortController();
    const readAllMemories = storage.readAllMemories;
    storage.readAllMemories = (options) => {
      controller.abort();
      return readAllMemories(options);
    };
    await warmRecallCaches(deps, storage, controller.signal);
    assert.deepEqual(reads, { corpus: 1, files: 0 });
  });
});

test("startup warms the storage that recall reads through, without holding the ready gate", async () => {
  const memoryDir = await mkTempMemoryDir("recall-cache-warmup-startup");
  const orchestrator = new Orchestrator(makeLifecycleConfig(memoryDir));
  const corpus = Promise.withResolvers<void>();
  let reads = 0;
  try {
    const seed = new StorageManager(memoryDir);
    await seed.ensureDirectories();
    await seed.writeMemory("preference", PREFERENCE, { confidence: 0.95, source: "test" });
    const recallStorage = await orchestrator.getStorage(orchestrator.config.defaultNamespace);
    const readAllMemories = recallStorage.readAllMemories.bind(recallStorage);
    recallStorage.readAllMemories = async () => {
      reads += 1;
      await corpus.promise;
      return readAllMemories();
    };

    await orchestrator.initialize();
    await orchestrator.deferredReady;
    // The fact-hash index is taken from the primary storage, so only the preferences read the corpus here.
    await eventually(async () => reads === 1, "the preference warm-up to start reading");

    // A recall that arrives now waits for the read already running; a later one reads nothing.
    const preferenceDeps = {
      config: orchestrator.config,
      isRecallSectionEnabled: (_id: string, enabled = true) => enabled,
    };
    const early = loadIrcPreferences(preferenceDeps, [recallStorage]);
    corpus.resolve();
    assert.equal((await early)?.length, 1);
    assert.equal((await loadIrcPreferences(preferenceDeps, [recallStorage]))?.length, 1);
    assert.equal(reads, 1);
  } finally {
    corpus.resolve();
    await orchestrator.destroy().catch(() => undefined);
    await cleanupDir(memoryDir);
  }
});
