/**
 * Retention gate inside the consolidation pass (#3833).
 *
 * `cleanExpiredTTL()` and `cleanExpiredCommitments()` delete files. On a
 * failover replica (`consolidationEnabled: false`) those deletes are the
 * primary's decision, and converge carries the deletion over, so an explicit
 * `remnic consolidate` on the replica must leave expired facts in place.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { recordCommitmentLedgerEntry, type CommitmentLedgerEntry } from "../commitment-ledger.js";
import { StorageManager } from "../storage.js";
import { ConsolidationRunCoordinator } from "./consolidation-run.js";
import type { ExtractionEngine } from "../extraction.js";
import type { PluginConfig } from "../types.js";

const EXPIRED_CONTENT = "candidate fact whose ttl already passed";

function asPluginConfig(fake: Partial<PluginConfig>): PluginConfig {
  // SAFETY: the coordinator reads only the members the retention gate needs.
  return fake as PluginConfig;
}

function asExtractionEngine(
  fake: Pick<ExtractionEngine, "consolidate" | "consolidateProfile">,
): ExtractionEngine {
  // SAFETY: the stub implements exactly the two members this Pick names.
  return fake as ExtractionEngine;
}

// SAFETY: propagation is disabled in every config here; the port is never used.
const UNUSED_DELIVERY_PORT = {
  prepare: async () => null,
  afterMutation: async () => {},
  cancel: () => {},
  deferPrepared: async () => {},
} as never;
// SAFETY: index removal is unused in this test.
const UNUSED_EMBEDDING_FALLBACK = { removeFromIndex: async () => {} } as never;
// SAFETY: node rebuild is unused in this test.
const UNUSED_TMT_BUILDER = { maybeRebuildNodes: async () => {} } as never;
// SAFETY: lifecycle policy, compression learning and tier migration are unused passes here.
const UNUSED_LIFECYCLE = {
  runFactArchival: async () => 0,
  runSummarization: async () => {},
  runTopicExtraction: async () => {},
} as never;
// SAFETY: compression guideline learning is an unused pass here.
const UNUSED_COMPRESSION = { runCompressionGuidelineLearningPass: async () => {} } as never;
// SAFETY: semantic consolidation and entity synthesis are unused passes here.
const UNUSED_SEMANTIC = {} as never;
// SAFETY: no recall section is configured in this test.
const UNUSED_RECALL_SECTIONS = { getRecallSectionEntry: () => undefined } as never;
// SAFETY: tier migration is an unused pass here.
const UNUSED_TIER_MIGRATION = { runCycle: async () => ({ migrated: 0 }) } as never;
// SAFETY: the pass records nothing here.
const UNUSED_STORAGE_ROUTER = { recordWrite: async () => {} } as never;

function makeCoordinator(storage: StorageManager, config: PluginConfig): ConsolidationRunCoordinator {
  return new ConsolidationRunCoordinator({
    config,
    getStorage: () => storage,
    getStorageRouter: () => UNUSED_STORAGE_ROUTER,
    // SAFETY: returns no consolidation items; the pass only runs housekeeping.
    getExtraction: () =>
      asExtractionEngine({
        async consolidate() {
          return { items: [], profileUpdates: [], entityUpdates: [] };
        },
        async consolidateProfile() {
          return { consolidatedProfile: "", removedCount: 0, summary: "" };
        },
      }),
    storageDirNamespace: () => "default",
    getDependencyPropagationDelivery: () => UNUSED_DELIVERY_PORT,
    embeddingFallback: UNUSED_EMBEDDING_FALLBACK,
    tmtBuilder: UNUSED_TMT_BUILDER,
    consolidationObservers: new Set(),
    getAccessTrackingBuffer: () => new Map(),
    lifecyclePolicyCoordinator: UNUSED_LIFECYCLE,
    compressionGuidelineCoordinator: UNUSED_COMPRESSION,
    semanticConsolidationCoordinator: UNUSED_SEMANTIC,
    entitySynthesisCoordinator: UNUSED_SEMANTIC,
    recallSectionCoordinator: UNUSED_RECALL_SECTIONS,
    tierMigrationCoordinator: UNUSED_TIER_MIGRATION,
    flushAccessTracking: async () => {},
    indexPersistedMemory: async () => {},
    autoConsolidateIdentity: async () => {},
    fastChatCompletion: async () => null,
  });
}

async function makeStorage(): Promise<{
  storage: StorageManager;
  rootDir: string;
  cleanup: () => Promise<void>;
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "remnic-retention-gate-"));
  const storage = new StorageManager(rootDir);
  // The pass early-returns below five memories; seed enough to reach retention.
  for (let i = 0; i < 4; i += 1) await storage.writeMemory("fact", `seed claim ${i}`);
  await storage.writeMemory("fact", EXPIRED_CONTENT, { expiresAt: "2020-01-01T00:00:00.000Z" });
  return { storage, rootDir, cleanup: () => rm(rootDir, { recursive: true, force: true }) };
}

// Relative to now, so the decay (30 days in gateConfig) never depends on the suite clock.
const DAY_MS = 24 * 60 * 60 * 1000;
const isoDaysAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString();

const LEDGER_ENTRY: CommitmentLedgerEntry = {
  schemaVersion: 1,
  entryId: "commitment-retention-gate",
  recordedAt: isoDaysAgo(90),
  sessionKey: "session-retention-gate",
  source: "manual",
  kind: "promise",
  state: "fulfilled",
  scope: "test",
  summary: "ship the thing",
  stateChangedAt: isoDaysAgo(60),
  resolvedAt: isoDaysAgo(60),
};

/** An open commitment whose due date has passed: the lifecycle pass moves it to `expired`. */
const OVERDUE_OPEN_ENTRY: CommitmentLedgerEntry = {
  schemaVersion: 1,
  entryId: "commitment-overdue-open",
  recordedAt: isoDaysAgo(3),
  sessionKey: "session-retention-gate",
  source: "manual",
  kind: "promise",
  state: "open",
  scope: "test",
  summary: "answer the email",
  dueAt: isoDaysAgo(1),
  stateChangedAt: isoDaysAgo(3),
};

/** Turns on the commitment-ledger lifecycle pass the coordinator gates on capabilities. */
function ledgerConfig(rootDir: string, overrides: Partial<PluginConfig> = {}): PluginConfig {
  return gateConfig({
    memoryDir: rootDir,
    creationMemoryEnabled: true,
    commitmentLedgerEnabled: true,
    commitmentLifecycleEnabled: true,
    ...overrides,
  });
}

function gateConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
  return asPluginConfig({
    memoryDir: "/synthetic/remnic-retention-gate-tests",
    queryAwareIndexingEnabled: false,
    consolidationEnabled: true,
    commitmentDecayDays: 30,
    dependencyPropagation: { enabled: false, maxDependents: 0, linkTypes: [], timeoutMs: 0, dryRun: true },
    ...overrides,
  });
}

async function expiredSurvives(storage: StorageManager): Promise<boolean> {
  const memories = await storage.readAllMemories();
  return memories.some((memory) => memory.content === EXPIRED_CONTENT);
}

test("a primary expires a TTL-expired fact during the consolidation pass", async () => {
  const { storage, cleanup } = await makeStorage();
  try {
    assert.equal(await expiredSurvives(storage), true, "fixture starts with the expired fact on disk");
    await makeCoordinator(storage, gateConfig()).run();
    assert.equal(await expiredSurvives(storage), false, "default config still runs TTL cleanup");
  } finally {
    await cleanup();
  }
});

test("a failover replica leaves a TTL-expired fact for the primary to decide", async () => {
  const { storage, cleanup } = await makeStorage();
  try {
    assert.equal(await expiredSurvives(storage), true, "fixture starts with the expired fact on disk");
    await makeCoordinator(storage, gateConfig({ consolidationEnabled: false })).run();
    assert.equal(await expiredSurvives(storage), true, "no retention delete on a replica");
  } finally {
    await cleanup();
  }
});

test("a primary deletes a resolved commitment-ledger entry past its decay", async () => {
  const { storage, rootDir, cleanup } = await makeStorage();
  try {
    const ledgerPath = await recordCommitmentLedgerEntry({ memoryDir: rootDir, entry: LEDGER_ENTRY });
    await makeCoordinator(storage, ledgerConfig(rootDir)).run();
    await assert.rejects(() => stat(ledgerPath), /ENOENT/);
  } finally {
    await cleanup();
  }
});

test("a failover replica still moves an overdue open commitment to expired", async () => {
  // The open -> expired transition rewrites an entry; it deletes nothing, so the
  // retention gate does not cover it and a replica keeps running it.
  const { storage, rootDir, cleanup } = await makeStorage();
  try {
    const ledgerPath = await recordCommitmentLedgerEntry({ memoryDir: rootDir, entry: OVERDUE_OPEN_ENTRY });
    await makeCoordinator(storage, ledgerConfig(rootDir, { consolidationEnabled: false })).run();
    // SAFETY: the file is the ledger entry the lifecycle pass itself rewrote (validated on write).
    const after = JSON.parse(await readFile(ledgerPath, "utf8")) as CommitmentLedgerEntry;
    assert.equal(after.state, "expired");
  } finally {
    await cleanup();
  }
});

test("a failover replica leaves a resolved commitment-ledger entry for the primary too", async () => {
  const { storage, rootDir, cleanup } = await makeStorage();
  try {
    const ledgerPath = await recordCommitmentLedgerEntry({ memoryDir: rootDir, entry: LEDGER_ENTRY });
    await makeCoordinator(storage, ledgerConfig(rootDir, { consolidationEnabled: false })).run();
    await assert.doesNotReject(() => stat(ledgerPath));
  } finally {
    await cleanup();
  }
});
