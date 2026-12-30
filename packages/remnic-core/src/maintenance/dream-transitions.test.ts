import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { parseConfig } from "../config.js";
import { SemanticConsolidationCoordinator } from "../orchestration/semantic-consolidation-coordinator.js";
import { type DreamTransition, dreamTransitionSchema } from "../semantic-consolidation.js";
import { StorageManager } from "../storage.js";
import { isLiveDreamMemory } from "./dream-transitions.js";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-dream-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new StorageManager(dir);
  const coordinator = new SemanticConsolidationCoordinator({
    config: parseConfig({ memoryDir: dir }),
    getStorage: () => storage,
    getFastLlm: () => assert.fail("explicit deltas must not invoke the LLM"),
    // SAFETY: this path only needs index removal, never an embedding provider.
    embeddingFallback: { removeFromIndex: async () => {} } as never,
    removeContentHashForMemory: async () => {},
    saveContentHashIndexes: async () => {},
  });
  async function run(transitions: DreamTransition[], dryRun = false) {
    const result = await coordinator.runSemanticConsolidation({ force: true, transitions, dryRun });
    assert.ok(result.dream);
    return result.dream;
  }
  return { storage, coordinator, run };
}

test("explicit REM update retains the previous body and links both versions", async (t) => {
  const { storage, coordinator } = await fixture(t);
  const old = await storage.writeMemory("fact", "Builds run on Monday.");
  const { dream } = await coordinator.runSemanticConsolidation({
    force: true,
    transitions: [{ op: "update", targetId: old.id, content: "Builds run on Friday." }],
  });
  assert.ok(dream);
  const prior = await storage.getMemoryById(old.id);
  const next = await storage.getMemoryById(dream.writtenIds[0]);
  assert.equal(prior?.content, "Builds run on Monday.");
  assert.equal(prior?.frontmatter.status, "superseded");
  assert.equal(prior.frontmatter.supersededBy, next?.frontmatter.id);
  assert.equal(next?.frontmatter.supersedes, old.id);
  assert.deepEqual(next.frontmatter.lineage, [old.id]);
  assert.equal(dream.metrics.updateRatio, 1);
});

test("new, extend and derive persist distinct linked detail without retiring parents", async (t) => {
  const { storage, run } = await fixture(t);
  const {
    writtenIds: [first, second],
  } = await run([
    { op: "new", category: "fact", content: "Builds run on Monday." },
    { op: "new", category: "fact", content: "The release window opens on Tuesday." },
  ]);
  const {
    writtenIds: [detail, insight],
    metrics,
  } = await run([
    { op: "extend", targetId: first, content: "Builds require two approvals." },
    { op: "derive", category: "decision", parentIds: [second, first], content: "Allow one day for testing." },
  ]);
  for (const key of [first, second]) {
    const parent = await storage.getMemoryById(key);
    assert.equal(parent?.frontmatter.status ?? "active", "active");
    assert.ok(parent);
  }
  const extension = await storage.getMemoryById(detail);
  assert.deepEqual(extension?.frontmatter.lineage, [first]);
  assert.equal(extension.frontmatter.supersedes, undefined);
  const derived = await storage.getMemoryById(insight);
  assert.deepEqual(derived?.frontmatter.lineage, [second, first]);
  assert.equal(derived.frontmatter.category, "decision");
  assert.equal(metrics.deriveRatio, 0.5);
  assert.equal(metrics.efficiency, 1);
});

test("forget uses a half-open TTL, preserves shorter expiries and delegates removal to retention", async (t) => {
  const { storage, run } = await fixture(t);
  const seed = await storage.writeMemory("fact", "Temporary booking.");
  const before = Date.now();
  const { metrics } = await run([{ op: "forget", targetId: seed.id, ttlMs: 60_000 }]);
  assert.equal(metrics.forgetRatio, 1);
  const scheduled = await storage.getMemoryById(seed.id);
  assert.ok(scheduled?.frontmatter.expiresAt);
  const at = Date.parse(scheduled.frontmatter.expiresAt);
  assert.ok(at >= before + 60_000 && at <= Date.now() + 60_000);
  assert.ok(isLiveDreamMemory(scheduled, storage.dir, at - 1));
  assert.ok(!isLiveDreamMemory(scheduled, storage.dir, at));
  const replay = await run([{ op: "forget", targetId: seed.id, ttlMs: 90_000 }]);
  assert.equal(replay.metrics.redundant, 1);
  const {
    writtenIds: [child],
  } = await run([{ op: "extend", targetId: seed.id, content: "Room 3." }]);
  assert.equal((await storage.getMemoryById(child))?.frontmatter.expiresAt, scheduled.frontmatter.expiresAt);
  await run([{ op: "forget", targetId: seed.id, expiresAt: "2020-01-01T00:00:00Z" }]);
  await assert.rejects(run([{ op: "extend", targetId: seed.id, content: "Another room." }]), /active parent/);
  assert.deepEqual(
    (await storage.cleanExpiredTTL()).map((m) => m.frontmatter.id),
    [seed.id]
  );
});

test("repeated expiry proposals collapse to the earliest deadline and updates inherit it", async (t) => {
  const { storage, run } = await fixture(t);
  const seed = await storage.writeMemory("fact", "Reserved for Monday.");
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const { writtenIds, metrics } = await run([
    { op: "forget", targetId: seed.id, ttlMs: 120_000 },
    { op: "forget", targetId: seed.id, expiresAt: deadline },
    { op: "update", targetId: seed.id, content: "Reserved for Friday." },
  ]);
  assert.equal(metrics.redundant, 1);
  assert.equal(metrics.forgetRatio, 0.5);
  assert.equal((await storage.getMemoryById(writtenIds[0]))?.frontmatter.expiresAt, deadline);
});

test("a blocked successor never retires the previous version", async (t) => {
  const { storage, run } = await fixture(t);
  const seed = await storage.writeMemory("fact", "Retain this version.");
  t.mock.method(storage, "writeSealedMemory", async () => ({ tombstoneBlocked: true }));
  await assert.rejects(run([{ op: "update", targetId: seed.id, content: "Blocked replacement." }]), /tombstone/);
  assert.equal((await storage.getMemoryById(seed.id))?.frontmatter.supersededBy, undefined);
});

test("density measures only novel statements across active M and earlier proposals", async (t) => {
  const { storage, run } = await fixture(t);
  const one = await storage.writeMemory("fact", "Tests run daily.");
  const two = await storage.writeMemory("fact", "Reports go to QA.");
  const batch: DreamTransition[] = [
    { op: "new", category: "fact", content: "  tests   RUN daily " },
    { op: "update", targetId: one.id, content: "Tests run daily." },
    { op: "derive", category: "fact", parentIds: [one.id, two.id], content: "Reports go to QA. Tests run daily." },
    { op: "extend", targetId: one.id, content: "Tests run daily. Tests do not run on holidays." },
    { op: "new", category: "fact", content: "Tests do not run on holidays." },
  ];
  const preview = await run(batch, true);
  assert.deepEqual(preview.writtenIds, []);
  assert.equal((await storage.readAllMemories()).length, 2);
  const applied = await run(batch);
  assert.deepEqual(applied.metrics, preview.metrics);
  assert.equal(applied.writtenIds.length, 1);
  assert.equal(applied.metrics.redundant, 4);
  assert.equal(applied.metrics.efficiency, 0.1);
  assert.deepEqual(applied.metrics.counts, { new: 0, update: 0, extend: 1, derive: 0, forget: 0 });
  assert.equal((await storage.getMemoryById(one.id))?.frontmatter.supersededBy, undefined);
  assert.equal((await run(batch)).metrics.efficiency, 0);
  assert.equal((await run([])).metrics.updateRatio, 0);
});

test("schema rejects malformed operations and mixed expiry forms", () => {
  const derive = { op: "derive", content: "Combined", category: "fact" };
  const forget = { op: "forget", targetId: "a" };
  for (const invalid of [
    { op: "merge", content: "Unknown" },
    { op: "new", category: "invented", content: "Unknown" },
    { op: "new", category: "fact", content: "  " },
    { op: "extend", targetId: "a", content: "Linked", supersedes: "b" },
    { op: "update", targetId: "  ", content: "Changed" },
    { ...derive, parentIds: ["a"] },
    { ...derive, parentIds: ["a", "a"] },
    forget,
    { ...forget, ttlMs: -1 },
    { ...forget, ttlMs: 8_640_000_000_000_000 },
    { ...forget, ttlMs: 0.5 },
    { ...forget, expiresAt: "2026-02-30T00:00:00Z" },
    { ...forget, ttlMs: 1, expiresAt: "2026-01-01T00:00:00Z" },
  ])
    assert.equal(dreamTransitionSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
});

test("planning rejects missing, protected or already-retired targets before writing", async (t) => {
  const { storage, run } = await fixture(t);
  const seed = await storage.writeMemory("fact", "Keep this record.");
  await assert.rejects(
    run([
      { op: "new", category: "fact", content: "Should not land." },
      { op: "extend", targetId: "missing", content: "No parent." },
    ]),
    /active parent/
  );
  await assert.rejects(
    run([
      { op: "update", targetId: seed.id, content: "Replacement." },
      { op: "extend", targetId: seed.id, content: "Stale." },
    ]),
    /active parent/
  );
  assert.equal((await storage.readAllMemories()).length, 1);
  await storage.updateMemoryFrontmatter(seed.id, { policyClass: "protected" });
  await assert.rejects(run([{ op: "forget", targetId: seed.id, ttlMs: 1000 }]), /protected/);
});

test("a lost supersession race quarantines the candidate rather than leaving two active versions", async (t) => {
  const { storage, run } = await fixture(t);
  const seed = await storage.writeMemory("fact", "Initial status.");
  t.mock.method(storage, "supersedeMemory", async () => false);
  await assert.rejects(run([{ op: "update", targetId: seed.id, content: "Losing candidate." }]), /target changed/);
  const active = (await storage.readAllMemories()).filter((m) => isLiveDreamMemory(m, storage.dir, Date.now()));
  assert.deepEqual(
    active.map((m) => m.frontmatter.id),
    [seed.id]
  );
});
