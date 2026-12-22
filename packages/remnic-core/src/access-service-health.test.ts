import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { EngramAccessService } from "./access-service.js";
import { parseConfig } from "./config.js";
import { TOKEN_CAPABILITIES_VERSION, tokenCapabilityStore } from "./access-token-capabilities.js";
import { namespaceCollectionName } from "./namespaces/search.js";
import { NamespaceStorageRouter } from "./namespaces/storage.js";
import { SmartBuffer } from "./buffer.js";
import type { Orchestrator } from "./orchestrator.js";
import type { SearchBackend } from "./search/port.js";

function makeQmd(overrides: Partial<SearchBackend> & Record<string, unknown>): SearchBackend {
  return {
    async probe() {
      return false;
    },
    isAvailable() {
      return false;
    },
    debugStatus() {
      return "backend=noop";
    },
    async search() {
      return [];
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
      return "skipped";
    },
    ...overrides,
  } as SearchBackend;
}

test("health reports active QMD version and collection state", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-qmd-"));
  try {
    const config = parseConfig({
      memoryDir,
      searchBackend: "qmd",
      qmdEnabled: true,
      qmdCollection: "remnic-memory",
    });
    const qmd = makeQmd({
      probe: async () => true,
      isAvailable: () => true,
      debugStatus: () => "cli=true daemon=false cliPath=qmd cliVersion=qmd 2.5.3",
      checkCollection: async (collection, execution) => {
        assert.equal(collection, "remnic-memory");
        assert.ok(execution?.signal instanceof AbortSignal);
        return "present";
      },
      getVersionStatus: () => ({
        installedVersion: "qmd 2.5.3",
        supportedVersion: "2.5.3",
        supported: true,
        newerThanSupported: false,
        upgradeAvailable: false,
        capabilities: { doctor: true },
      }),
      isDaemonMode: () => false,
    });
    const service = new EngramAccessService({
      config,
      qmd,
      async getStorage() {
        return { dir: memoryDir };
      },
    } as unknown as Orchestrator);

    const health = await service.health();

    assert.equal(health.qmdEnabled, true);
    assert.deepEqual(health.qmd, {
      enabled: true,
      active: true,
      degraded: false,
      mode: "cli",
      collection: "remnic-memory",
      collectionState: "present",
      installedVersion: "qmd 2.5.3",
      supportedVersion: "2.5.3",
      supported: true,
      upgradeAvailable: false,
      doctorAvailable: true,
      debugStatus: "cli=true daemon=false cliPath=qmd cliVersion=qmd 2.5.3",
      pendingEmbeddings: null,
      oldestPendingAgeMs: null,
      embeddingBacklogThreshold: 1000,
    });
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health reports replica divergence disabled by default (no peers -> behaves as today)", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-replica-"));
  try {
    const config = parseConfig({ memoryDir });
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({}),
      async getStorage() {
        return { dir: memoryDir };
      },
    } as unknown as Orchestrator);

    const health = await service.health();

    assert.equal(health.replica.enabled, false);
    assert.equal(health.replica.pending, false);
    assert.equal(health.replica.polledAt, null);
    assert.equal(health.replica.peers.length, 0);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health treats qmdEmbeddingBacklogThreshold 0 as backlog degradation disabled", async () => {
  const config = parseConfig({ qmdEnabled: true, qmdEmbeddingBacklogThreshold: 0 });
  const qmd = makeQmd({
    probe: async () => true,
    isAvailable: () => true,
    checkCollection: async () => "present",
    status: async () => ({ pendingEmbeddings: 42, oldestPendingAgeMs: 90_000, totalFiles: 100, embeddedFiles: 58 }),
  });
  const service = new EngramAccessService({
    config,
    qmd,
    async getStorage() {
      return { dir: path.join(os.tmpdir(), "remnic-health-mock") };
    },
  } as unknown as Orchestrator);

  const health = await service.health();
  assert.equal(health.qmd?.degraded, false);
  assert.equal(health.qmd?.degradedReason, undefined);
  assert.equal(health.qmd?.pendingEmbeddings, 42);
  assert.equal(health.qmd?.embeddingBacklogThreshold, 0);
});

test("health marks QMD degraded when pending embeddings exceed a positive threshold", async () => {
  const config = parseConfig({ qmdEnabled: true, qmdEmbeddingBacklogThreshold: 10 });
  const qmd = makeQmd({
    probe: async () => true,
    isAvailable: () => true,
    checkCollection: async () => "present",
    status: async () => ({ pendingEmbeddings: 42, oldestPendingAgeMs: 90_000, totalFiles: 100, embeddedFiles: 58 }),
  });
  const service = new EngramAccessService({
    config,
    qmd,
    async getStorage() {
      return { dir: path.join(os.tmpdir(), "remnic-health-mock") };
    },
  } as unknown as Orchestrator);

  const health = await service.health();
  assert.equal(health.qmd?.degraded, true);
  assert.match(health.qmd?.degradedReason ?? "", /embedding-backlog/);
  assert.equal(health.qmd?.pendingEmbeddings, 42);
  assert.equal(health.qmd?.embeddingBacklogThreshold, 10);
});

test("health marks QMD as degraded when configured search falls back to noop", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-qmd-degraded-"));
  try {
    const config = parseConfig({
      memoryDir,
      searchBackend: "qmd",
      qmdEnabled: true,
      qmdCollection: "remnic-memory",
    });
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({}),
      async getStorage() {
        return { dir: memoryDir };
      },
    } as unknown as Orchestrator);

    const health = await service.health();

    assert.equal(health.qmd.active, false);
    assert.equal(health.qmd.degraded, true);
    assert.equal(health.qmd.mode, "fallback");
    assert.equal(health.qmd.collectionState, "unknown");
    assert.equal(health.qmd.debugStatus, "backend=noop");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health marks QMD as degraded when the checked collection is missing", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-qmd-missing-"));
  try {
    const config = parseConfig({
      memoryDir,
      searchBackend: "qmd",
      qmdEnabled: true,
      qmdCollection: "remnic-memory",
    });
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({
        probe: async () => true,
        isAvailable: () => true,
        debugStatus: () => "cli=true daemon=false cliPath=qmd cliVersion=qmd 2.5.3",
        checkCollection: async () => "missing",
        isDaemonMode: () => false,
      }),
      async getStorage() {
        return { dir: memoryDir };
      },
    } as unknown as Orchestrator);

    const health = await service.health();

    assert.equal(health.qmd.collectionState, "missing");
    assert.equal(health.qmd.active, false);
    assert.equal(health.qmd.degraded, true);
    assert.equal(health.qmd.mode, "fallback");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health reports degraded diagnostics when read-only root QMD probe fails", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-qmd-stale-probe-"));
  try {
    const config = parseConfig({
      memoryDir,
      searchBackend: "qmd",
      qmdEnabled: true,
      qmdCollection: "remnic-memory",
    });
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({
        probe: async () => false,
        isAvailable: () => true,
        debugStatus: () => "cli=true daemon=false cliPath=qmd cliVersion=qmd 2.5.3",
        checkCollection: async () => "present",
        isDaemonMode: () => false,
      }),
      async getStorage() {
        return { dir: memoryDir };
      },
    } as unknown as Orchestrator);

    const health = await service.health();

    assert.equal(health.qmd.active, true);
    assert.equal(health.qmd.degraded, true);
    assert.equal(health.qmd.mode, "cli");
    assert.equal(health.qmd.collectionState, "unknown");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health uses read-only root QMD availability checks", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-qmd-readonly-"));
  try {
    const config = parseConfig({
      memoryDir,
      searchBackend: "qmd",
      qmdEnabled: true,
      qmdCollection: "remnic-memory",
    });
    let checkAvailabilityCalled = false;
    let probeCalled = false;
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({
        probe: async () => {
          probeCalled = true;
          return true;
        },
        checkAvailability: async (execution) => {
          checkAvailabilityCalled = true;
          assert.ok(execution?.signal instanceof AbortSignal);
          return true;
        },
        isAvailable: () => true,
        debugStatus: () => "cli=true daemon=false cliPath=qmd cliVersion=qmd 2.5.3",
        checkCollection: async () => "present",
        isDaemonMode: () => false,
      }),
      async getStorage() {
        return { dir: memoryDir };
      },
    } as unknown as Orchestrator);

    const health = await service.health();

    assert.equal(checkAvailabilityCalled, true);
    assert.equal(probeCalled, false);
    assert.equal(health.qmd.active, true);
    assert.equal(health.qmd.degraded, false);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health reports namespace-scoped QMD backend state", async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-qmd-ns-"));
  try {
    const teamDir = path.join(rootDir, "namespaces", "team");
    const config = parseConfig({
      memoryDir: rootDir,
      namespacesEnabled: true,
      defaultNamespace: "default",
      searchBackend: "qmd",
      qmdEnabled: true,
      qmdCollection: "remnic-memory",
      namespacePolicies: [{ name: "team", readPrincipals: [], writePrincipals: [] }],
    });
    const expectedCollection = namespaceCollectionName("remnic-memory", "team", {
      defaultNamespace: "default",
    });
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({}),
      async getStorage(namespace: string) {
        return { dir: namespace === "team" ? teamDir : rootDir };
      },
      async searchHealthForNamespace(namespace: string, execution?: { signal?: AbortSignal }) {
        assert.equal(namespace, "team");
        assert.ok(execution?.signal instanceof AbortSignal);
        return {
          collection: expectedCollection,
          available: true,
          collectionState: "present",
          debugStatus: "cli=true daemon=false cliPath=qmd cliVersion=qmd 2.5.3",
          installedVersion: "qmd 2.5.3",
          supportedVersion: "2.5.3",
          supported: true,
          upgradeAvailable: false,
          doctorAvailable: true,
          daemonMode: false,
        };
      },
    } as unknown as Orchestrator);

    const health = await service.health("team");

    assert.equal(health.memoryDir, teamDir);
    assert.equal(health.qmd.active, true);
    assert.equal(health.qmd.degraded, false);
    assert.equal(health.qmd.collection, expectedCollection);
    assert.equal(health.qmd.collectionState, "present");
    assert.equal(health.qmd.installedVersion, "qmd 2.5.3");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("health marks namespace QMD unknown collection state degraded", async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-qmd-ns-unknown-"));
  try {
    const teamDir = path.join(rootDir, "namespaces", "team");
    const config = parseConfig({
      memoryDir: rootDir,
      namespacesEnabled: true,
      defaultNamespace: "default",
      searchBackend: "qmd",
      qmdEnabled: true,
      qmdCollection: "remnic-memory",
      namespacePolicies: [{ name: "team", readPrincipals: [], writePrincipals: [] }],
    });
    const expectedCollection = namespaceCollectionName("remnic-memory", "team", {
      defaultNamespace: "default",
    });
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({}),
      async getStorage(namespace: string) {
        return { dir: namespace === "team" ? teamDir : rootDir };
      },
      async searchHealthForNamespace(namespace: string, execution?: { signal?: AbortSignal }) {
        assert.equal(namespace, "team");
        assert.ok(execution?.signal instanceof AbortSignal);
        return {
          collection: expectedCollection,
          available: true,
          collectionState: "unknown",
          debugStatus: "cli=true collection=unknown",
          installedVersion: "qmd 2.5.3",
          supportedVersion: "2.5.3",
          supported: true,
          upgradeAvailable: false,
          doctorAvailable: true,
          daemonMode: false,
        };
      },
    } as unknown as Orchestrator);

    const health = await service.health("team");

    assert.equal(health.memoryDir, teamDir);
    assert.equal(health.qmd.active, true);
    assert.equal(health.qmd.degraded, true);
    assert.equal(health.qmd.collection, expectedCollection);
    assert.equal(health.qmd.collectionState, "unknown");
    assert.equal(health.qmd.mode, "cli");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("health keeps namespace QMD failures scoped to the namespace", async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-qmd-ns-fail-"));
  try {
    const teamDir = path.join(rootDir, "namespaces", "team");
    const config = parseConfig({
      memoryDir: rootDir,
      namespacesEnabled: true,
      defaultNamespace: "default",
      searchBackend: "qmd",
      qmdEnabled: true,
      qmdCollection: "remnic-memory",
      namespacePolicies: [{ name: "team", readPrincipals: [], writePrincipals: [] }],
    });
    const expectedCollection = namespaceCollectionName("remnic-memory", "team", {
      defaultNamespace: "default",
    });
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({
        probe: async () => true,
        isAvailable: () => true,
        debugStatus: () => "root-qmd-should-not-leak",
        checkCollection: async () => "present",
      }),
      async getStorage(namespace: string) {
        return { dir: namespace === "team" ? teamDir : rootDir };
      },
      async searchHealthForNamespace() {
        throw new Error(`namespace probe timed out at ${teamDir}/qmd/index.sqlite`);
      },
    } as unknown as Orchestrator);

    const health = await service.health("team");

    assert.equal(health.memoryDir, teamDir);
    assert.equal(health.qmd.collection, expectedCollection);
    assert.equal(health.qmd.active, false);
    assert.equal(health.qmd.degraded, true);
    assert.equal(health.qmd.collectionState, "unknown");
    assert.equal(health.qmd.mode, "fallback");
    assert.equal(health.qmd.debugStatus, "backend=namespace-unavailable error=Error");
    assert.doesNotMatch(health.qmd.debugStatus, /root-qmd-should-not-leak/);
    assert.doesNotMatch(health.qmd.debugStatus, /index\.sqlite/);
    assert.doesNotMatch(health.qmd.debugStatus, /remnic-health-qmd-ns-fail/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("health surfaces extraction liveness as degraded when the buffer is non-empty and the watermark is stale", async (t) => {
  const nowMs = Date.parse("2026-07-30T12:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: nowMs });
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-liveness-"));
  try {
    const oldTs = new Date(nowMs - 10_000).toISOString();
    const config = parseConfig({ memoryDir, qmdEnabled: false, extractionLiveness: { staleWindowMs: 1000 } });
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({}),
      buffer: {
        getBufferSnapshot: async () => ({ bufferedSessionCount: 3, pendingTurnCount: 12, oldestTurnTimestamp: oldTs }),
      },
      // The extraction watermark is read from the daemon-global root store,
      // not the per-namespace store (issue #2151).
      storage: {
        loadMeta: async () => ({
          lastExtractionAt: oldTs,
          extractionCount: 4,
          lastConsolidationAt: null,
          totalMemories: 0,
          totalEntities: 0,
        }),
      },
      async getStorage() {
        return { dir: memoryDir };
      },
    } as unknown as Orchestrator);

    const health = await service.health();
    assert.equal(health.extraction.degraded, true);
    assert.equal(health.extraction.bufferedSessionCount, 3);
    assert.equal(health.extraction.pendingTurnCount, 12);
    assert.equal(health.extraction.lastExtractionAt, oldTs);
    assert.equal(health.extraction.oldestBufferedTurnAgeMs, 10_000);
    assert.ok(
      health.extraction.degradedReason !== null && health.extraction.degradedReason.length > 0,
      "degraded reason is populated"
    );
    const scopedHealth = await tokenCapabilityStore.run(
      { version: TOKEN_CAPABILITIES_VERSION, namespaces: ["default"] },
      () => service.health()
    );
    assert.equal(scopedHealth.extraction.lastExtractionAt, null);
    assert.equal(scopedHealth.extraction.degraded, true);
    assert.equal(scopedHealth.extraction.bufferedSessionCount, 3);
    assert.equal(scopedHealth.extraction.pendingTurnCount, 12);
    assert.equal(scopedHealth.extraction.oldestBufferedTurnAgeMs, 10_000);
    assert.match(scopedHealth.extraction.degradedReason ?? "", /3 buffered session/);
    assert.match(scopedHealth.extraction.degradedReason ?? "", /12 turn\(s\) pending extraction/);
    assert.doesNotMatch(scopedHealth.extraction.degradedReason ?? "", /last succeeded|unreadable/);
  } finally {
    t.mock.timers.reset();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health reports extraction liveness ok when the buffer is empty (nothing to extract)", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-liveness-ok-"));
  try {
    const oldTs = new Date(Date.now() - 10_000).toISOString();
    const config = parseConfig({ memoryDir, qmdEnabled: false, extractionLiveness: { staleWindowMs: 1000 } });
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({}),
      buffer: {
        getBufferSnapshot: async () => ({ bufferedSessionCount: 0, pendingTurnCount: 0, oldestTurnTimestamp: null }),
      },
      storage: {
        loadMeta: async () => ({
          lastExtractionAt: oldTs,
          extractionCount: 4,
          lastConsolidationAt: null,
          totalMemories: 0,
          totalEntities: 0,
        }),
      },
      async getStorage() {
        return { dir: memoryDir };
      },
    } as unknown as Orchestrator);

    const health = await service.health();
    assert.equal(health.extraction.degraded, false);
    assert.equal(health.extraction.bufferedSessionCount, 0);
    assert.equal(health.extraction.lastExtractionAt, oldTs);
    const scopedHealth = await tokenCapabilityStore.run(
      { version: TOKEN_CAPABILITIES_VERSION, namespaces: ["default"] },
      () => service.health()
    );
    assert.equal(scopedHealth.extraction.degraded, health.extraction.degraded);
    assert.equal(scopedHealth.extraction.lastExtractionAt, null);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health returns one daemon-global aggregate extraction verdict for every namespace", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-liveness-ns-"));
  try {
    const namespaceDirs: Record<string, string> = {
      fresh: path.join(memoryDir, "namespaces", "fresh"),
      stale: path.join(memoryDir, "namespaces", "stale"),
    };
    await Promise.all(Object.values(namespaceDirs).map((dir) => mkdir(dir, { recursive: true })));
    const freshTs = new Date().toISOString();
    const staleTs = new Date(Date.now() - 7_200_000).toISOString();
    const config = parseConfig({
      memoryDir,
      qmdEnabled: false,
      namespacesEnabled: true,
      defaultNamespace: "default",
      extractionLiveness: { staleWindowMs: 3_600_000 },
    });
    const perNamespaceMeta: Record<string, string | null> = {
      default: staleTs,
      fresh: freshTs,
      stale: staleTs,
    };
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({}),
      buffer: {
        getBufferSnapshot: async () => ({
          bufferedSessionCount: 3,
          pendingTurnCount: 12,
          oldestTurnTimestamp: staleTs,
        }),
      },
      storage: {
        dir: memoryDir,
        loadMeta: async () => ({
          lastExtractionAt: staleTs,
          extractionCount: 4,
          lastConsolidationAt: null,
          totalMemories: 0,
          totalEntities: 0,
        }),
      },
      async getStorage(namespace?: string) {
        const resolved = namespace ?? "default";
        return {
          dir: namespaceDirs[resolved] ?? memoryDir,
          loadMeta: async () => ({
            lastExtractionAt: perNamespaceMeta[resolved] ?? null,
            extractionCount: 4,
            lastConsolidationAt: null,
            totalMemories: 0,
            totalEntities: 0,
          }),
        };
      },
    } as unknown as Orchestrator);

    await service.health();
    const serviceWithCache = service as unknown as {
      corpusWatermarkCache: { whenIdle(): Promise<void> };
    };
    await serviceWithCache.corpusWatermarkCache.whenIdle();

    const fresh = (await service.health("fresh")).extraction;
    const stale = (await service.health("stale")).extraction;
    const def = (await service.health()).extraction;
    assert.equal(stale.degraded, fresh.degraded, "degraded must not vary by namespace");
    assert.equal(def.degraded, fresh.degraded, "default health matches namespaced health");
    assert.equal(stale.lastExtractionAt, fresh.lastExtractionAt, "watermark must not vary by namespace");
    assert.equal(def.lastExtractionAt, fresh.lastExtractionAt);
    assert.equal(stale.degradedReason, fresh.degradedReason);
    assert.equal(fresh.degraded, false);
    assert.equal(fresh.lastExtractionAt, freshTs);
    assert.equal(fresh.watermarkScope, "aggregate");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health reports extraction liveness degraded when the buffer read fails (§22)", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-liveness-readfail-"));
  try {
    const freshTs = new Date().toISOString();
    const config = parseConfig({ memoryDir, qmdEnabled: false, extractionLiveness: { staleWindowMs: 3_600_000 } });
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({}),
      buffer: {
        getBufferSnapshot: async () => {
          throw new Error("buffer file corrupt");
        },
      },
      // Fresh watermark → the ONLY fault is the unreadable buffer, proving the
      // read failure (not staleness) drives the degradation.
      storage: {
        loadMeta: async () => ({
          lastExtractionAt: freshTs,
          extractionCount: 4,
          lastConsolidationAt: null,
          totalMemories: 0,
          totalEntities: 0,
        }),
      },
      async getStorage() {
        return { dir: memoryDir };
      },
    } as unknown as Orchestrator);

    const health = await service.health();
    assert.equal(health.extraction.degraded, true, "an unreadable buffer must not report a healthy pipeline");
    assert.match(health.extraction.degradedReason ?? "", /unreadable/);
    assert.match(health.extraction.degradedReason ?? "", /buffer file corrupt/);
    const scopedHealth = await tokenCapabilityStore.run(
      { version: TOKEN_CAPABILITIES_VERSION, namespaces: ["default"] },
      () => service.health()
    );
    assert.equal(scopedHealth.extraction.lastExtractionAt, null);
    assert.match(scopedHealth.extraction.degradedReason ?? "", /extraction buffer unreadable/);
    assert.doesNotMatch(scopedHealth.extraction.degradedReason ?? "", /buffer file corrupt/);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health reports extraction liveness degraded when the watermark (meta) read fails (§22)", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-liveness-metafail-"));
  try {
    const config = parseConfig({ memoryDir, qmdEnabled: false, extractionLiveness: { staleWindowMs: 3_600_000 } });
    const service = new EngramAccessService({
      config,
      qmd: makeQmd({}),
      // Empty buffer: proves the meta-read failure alone drives the degradation.
      buffer: {
        getBufferSnapshot: async () => ({ bufferedSessionCount: 0, pendingTurnCount: 0, oldestTurnTimestamp: null }),
      },
      storage: {
        loadMeta: async () => {
          throw new Error("meta.json unreadable");
        },
      },
      async getStorage() {
        return { dir: memoryDir };
      },
    } as unknown as Orchestrator);

    const health = await service.health();
    assert.equal(health.extraction.degraded, true, "an unreadable watermark must not report a healthy pipeline");
    assert.match(health.extraction.degradedReason ?? "", /watermark unreadable/);
    assert.match(health.extraction.degradedReason ?? "", /meta\.json unreadable/);
    const scopedHealth = await tokenCapabilityStore.run(
      { version: TOKEN_CAPABILITIES_VERSION, namespaces: ["default"] },
      () => service.health()
    );
    assert.equal(scopedHealth.extraction.lastExtractionAt, null);
    assert.match(scopedHealth.extraction.degradedReason ?? "", /extraction watermark unreadable/);
    assert.doesNotMatch(scopedHealth.extraction.degradedReason ?? "", /meta\.json unreadable/);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health surfaces extraction-LLM availability and last failure reason (#3140)", async () => {
  const {
    getExtractionLlmHealth,
    recordExtractionLlmFailure,
    recordExtractionLlmSuccess,
    resetExtractionLlmHealthForTests,
  } = await import("./extraction-llm-health.js");
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-llm-"));
  const makeService = () =>
    new EngramAccessService({
      config: parseConfig({ memoryDir }),
      qmd: makeQmd({}),
      async getStorage() {
        return { dir: memoryDir };
      },
    } as unknown as Orchestrator);
  try {
    resetExtractionLlmHealthForTests();
    recordExtractionLlmFailure("no_models", Date.now());
    const unhealthy = await makeService().health();
    assert.equal(unhealthy.extraction.llmReachable, false);
    assert.equal(unhealthy.extraction.lastFailureReason, "no_models");
    assert.equal(unhealthy.extraction.lastFailureAt, getExtractionLlmHealth().lastFailureAt);

    // A recovered extractor reads reachable with no stale reason.
    recordExtractionLlmSuccess();
    const healthy = await makeService().health();
    assert.equal(healthy.extraction.llmReachable, true);
    assert.equal(healthy.extraction.lastFailureReason, null);
    assert.equal(healthy.extraction.lastFailureAt, null);
  } finally {
    resetExtractionLlmHealthForTests();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

// ── #3442: claimed drain backlog in the extraction block ─────────────────────

test("health reports claimed drain backlog totals and degrades when the oldest claimed turn is stale", async (t) => {
  const nowMs = Date.parse("2026-07-30T12:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: nowMs });
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-claims-"));
  try {
    const config = parseConfig({ memoryDir, qmdEnabled: false, extractionLiveness: { staleWindowMs: 1000 } });
    const router = new NamespaceStorageRouter(config);
    // Seed REAL claims so the provider's sidecar scan sees them: one stuck
    // (oldest 10s > 1s window) and one fresh. Claims live under <baseDir>/state.
    const drainDir = path.join(memoryDir, "state", "buffer", "drain");
    await mkdir(drainDir, { recursive: true });
    const writeClaim = async (n: number, pending: number, oldestTurnAt: string) => {
      const body = path.join(drainDir, `s-${String(n).padStart(64, "0")}.json`);
      await writeFile(body, JSON.stringify({ key: `k${n}`, entry: { turns: [] } }));
      const identity = await stat(body);
      await writeFile(`${body}.count`, JSON.stringify({ key: `k${n}`, size: identity.size, mtimeMs: identity.mtimeMs, pending, drained: 0, oldestTurnAt }));
    };
    await writeClaim(1, 5, new Date(nowMs - 10_000).toISOString());
    await writeClaim(2, 7, new Date(nowMs - 100).toISOString());
    // SAFETY: /health reads only buffer.getBufferSnapshot; the rest of SmartBuffer is unused by this path.
    const buffer = {
      getBufferSnapshot: async () => ({ bufferedSessionCount: 0, pendingTurnCount: 0, oldestTurnTimestamp: null }),
    } as SmartBuffer;
    const fake = {
      config,
      qmd: makeQmd({}),
      // In-memory buffer is EMPTY: every pending turn lives in drain claims.
      buffer,
      storage: await router.storageFor(config.defaultNamespace),
      getStorage: (namespace?: string) => router.storageFor(namespace ?? config.defaultNamespace),
    };
    // SAFETY: /health touches only config, qmd, buffer.getBufferSnapshot, storage.loadMeta, storage.bufferDrainClaims and getStorage; the rest of the Orchestrator is unused here.
    const service = new EngramAccessService(fake as Orchestrator);

    const health = await service.health();
    assert.equal(health.extraction.degraded, true, "an old claimed backlog degrades even with a fresh watermark");
    assert.equal(health.extraction.claimedSessionCount, 2);
    assert.equal(health.extraction.claimedPendingTurnCount, 12);
    assert.equal(health.extraction.oldestClaimedTurnAgeMs, 10_000);
    assert.equal(health.extraction.oldestClaimedAgeBasis, "turn");
    assert.equal(health.extraction.claimedBacklogTruncated, false);
    assert.equal(health.extraction.claimedBacklogUnverified, 0);
    assert.equal(health.extraction.claimedBacklogPendingInbox, 0);
    assert.match(health.extraction.degradedReason ?? "", /claimed drain backlog/);
    assert.match(health.extraction.degradedReason ?? "", /12 claimed turn/);

    const scopedHealth = await tokenCapabilityStore.run(
      { version: TOKEN_CAPABILITIES_VERSION, namespaces: ["default"] },
      () => service.health()
    );
    assert.equal(scopedHealth.extraction.degraded, true);
    assert.match(scopedHealth.extraction.degradedReason ?? "", /claimed drain backlog|claimed turn/);
    assert.doesNotMatch(scopedHealth.extraction.degradedReason ?? "", /0 buffered session/);
  } finally {
    t.mock.timers.reset();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("health reports claim totals without degrading while the oldest claimed turn is inside the window", async (t) => {
  const nowMs = Date.parse("2026-07-30T12:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: nowMs });
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-claims-fresh-"));
  try {
    const config = parseConfig({ memoryDir, qmdEnabled: false, extractionLiveness: { staleWindowMs: 1000 } });
    const router = new NamespaceStorageRouter(config);
    const drainDir = path.join(memoryDir, "state", "buffer", "drain");
    await mkdir(drainDir, { recursive: true });
    const body = path.join(drainDir, `s-${"0".repeat(64)}.json`);
    await writeFile(body, JSON.stringify({ key: "k1", entry: { turns: [] } }));
    const identity = await stat(body);
    await writeFile(`${body}.count`, JSON.stringify({ key: "k1", size: identity.size, mtimeMs: identity.mtimeMs, pending: 12, drained: 0, oldestTurnAt: new Date(nowMs - 100).toISOString() }));
    // SAFETY: /health reads only buffer.getBufferSnapshot; the rest of SmartBuffer is unused by this path.
    const buffer = {
      getBufferSnapshot: async () => ({ bufferedSessionCount: 0, pendingTurnCount: 0, oldestTurnTimestamp: null }),
    } as SmartBuffer;
    const fake = {
      config,
      qmd: makeQmd({}),
      buffer,
      storage: await router.storageFor(config.defaultNamespace),
      getStorage: (namespace?: string) => router.storageFor(namespace ?? config.defaultNamespace),
    };
    // SAFETY: /health touches only config, qmd, buffer.getBufferSnapshot, storage.loadMeta, storage.bufferDrainClaims and getStorage; the rest of the Orchestrator is unused here.
    const service = new EngramAccessService(fake as Orchestrator);

    const health = await service.health();
    assert.equal(health.extraction.degraded, false);
    assert.equal(health.extraction.claimedSessionCount, 1);
    assert.equal(health.extraction.claimedPendingTurnCount, 12);
    assert.equal(health.extraction.degradedReason, null);
  } finally {
    t.mock.timers.reset();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("repeat health calls answer from cache without probing QMD again", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-health-swr-"));
  try {
    let probes = 0;
    let hang = false;
    const qmd = makeQmd({
      probe: async () => {
        probes += 1;
        return hang ? new Promise<boolean>(() => {}) : true;
      },
      isAvailable: () => true,
    });
    const host: Orchestrator = Object.assign(Object.create(null), {
      config: parseConfig({ memoryDir, searchBackend: "qmd", qmdEnabled: true }),
      qmd,
      async getStorage() {
        return { dir: memoryDir };
      },
    });
    const service = new EngramAccessService(host);

    const first = await service.health();
    hang = true;
    const second = await service.health();

    assert.equal(probes, 1);
    assert.deepEqual(second.qmd, first.qmd);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
