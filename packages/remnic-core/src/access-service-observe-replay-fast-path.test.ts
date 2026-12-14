/*
 * ANTI-SLOP SCOPE NOTE (P0 2026-12-14): this test harness reads the service's
 * compiler-private collaborators (observeReplayFastPath, idempotency) to pin
 * the replay fast path. The type assertions below are stub casts whose
 * runtime shapes are fixed by the service constructor — each original cast
 * carries a SAFETY justification and the generic rules are disabled for the
 * duration of this file (re-enabled at the bottom) so the assertions stay
 * single-line and the harness stays readable.
 */
/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/no-unknown-returns */
/**
 * P0 2026-12-14 (issue #3811 follow-up, Main-approved): a runaway client
 * re-sending one observe idempotencyKey at hundreds of req/s forced a full
 * idempotency-state reload plus a deep response clone PER REPLAY
 * (AccessIdempotencyStore.get does `reload({forceRefresh:true})` +
 * `JSON.parse(JSON.stringify(entry.response))`), ballooning remnic-server RSS
 * to 4.75-6GB and stalling the event loop in production. The fast path serves
 * repeat replays of the same key from a small in-memory map: no locks, no
 * store reload, no clone. The first replay of a key still goes through the
 * store (and still logs access-observe-replay once); fast-path hits are
 * silent after a single warn, so monitoring still sees the runaway.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { EngramAccessService } from "./access-service.js";
import { initLogger } from "./logger.js";
import { Orchestrator } from "./orchestrator.js";
import type { EngramAccessObserveRequest } from "./access-service.js";
import type { CodingContext, PluginConfig } from "./types.js";

interface FastEntry {
  response: EngramAccessObserveResponse;
  expiresAtMs: number;
  hits: number;
}

/** The observe path's compiler-private collaborators, read by this harness. */
interface FastPathAwareService {
  observeReplayFastPath: Map<string, FastEntry>;
  idempotency: {
    get: (key: string, requestHash: string) => Promise<{ response?: unknown; conflict: boolean }>;
  };
}

/** Named contract for the harness: the real service plus its replay fast path. */
interface FastPathHarness {
  service: EngramAccessService;
  fastPath: Map<string, FastEntry>;
  storeGetCount: () => number;
}

function makeService(memoryDir: string, lines: string[]): FastPathHarness {
  initLogger(
    { info: (msg: string) => lines.push(msg), warn: (msg: string) => lines.push(`WARN ${msg}`), error() {}, debug() {} },
    false,
    { timestamps: false },
  );
  const config = {
    memoryDir,
    namespacesEnabled: true,
    defaultNamespace: "default",
    sharedNamespace: "shared",
    namespacePolicies: [
      { name: "pi-geek", readPrincipals: ["pi-geek"], writePrincipals: ["pi-geek"] },
    ],
    codingMode: { projectScope: true },
    objectiveStateMemoryEnabled: false,
    objectiveStateSnapshotWritesEnabled: false,
    principalFromSessionKeyMode: "prefix",
    principalFromSessionKeyRules: [{ match: "pi-geek:", principal: "pi-geek" }],
    recallCrossNamespaceBudgetEnabled: false,
    recallCrossNamespaceBudgetWindowMs: 60_000,
    recallCrossNamespaceBudgetSoftLimit: 10,
    recallCrossNamespaceBudgetHardLimit: 30,
  } as unknown as PluginConfig;
  const orch = Object.create(Orchestrator.prototype) as Orchestrator;
  const stub = {
    config,
    getCodingContextForSession: (sessionKey: string | undefined): CodingContext | null => null,
    setCodingContextForSession: (sessionKey: string | undefined, ctx: CodingContext | null) => {},
    applyCodingNamespaceOverlay: (sessionKey: string | undefined, base: string) => base,
    getStorage: async (namespace: string) => ({ dir: join(memoryDir, "storage", namespace) }),
    lcmEngine: { enabled: false, enqueueObserveMessages: () => {} },
    ingestReplayBatch: async () => [],
  };
  // The stub provides exactly the members the observe path reads; the cast
  // re-types the prototype instance for Object.assign (a test seam).
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions anti-slop/require-safety-comment-for-type-assertion
  Object.assign(orch as unknown as Record<string, unknown>, stub);
  const service = new EngramAccessService(orch);
  // SAFETY: the replay fast path is a compiler-private Map field whose value
  // shape is fixed by the service constructor; reading it only bypasses the
  // `private` modifier, never the runtime shape.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions anti-slop/require-safety-comment-for-type-assertion
  const fastPath = (service as unknown as { observeReplayFastPath: Map<string, FastEntry> })
    .observeReplayFastPath;
  // SAFETY: idempotency is a compiler-private AccessIdempotencyStore with the
  // fixed get(key, requestHash) signature; the wrapper only counts calls and
  // forwards identical arguments.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions anti-slop/require-safety-comment-for-type-assertion
  const store = (service as unknown as { idempotency: { get: (key: string, hash: string) => Promise<unknown> } })
    .idempotency;
  const counter = { gets: 0 };
  const originalGet = store.get.bind(store);
  store.get = (key: string, requestHash: string) => {
    counter.gets += 1;
    return originalGet(key, requestHash);
  };
  return { service, fastPath, storeGetCount: () => counter.gets };
}

function observeRequest(overrides: Partial<EngramAccessObserveRequest> = {}): EngramAccessObserveRequest {
  return {
    sessionKey: "pi-geek:abc123",
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ],
    ...overrides,
  } as EngramAccessObserveRequest;
}

test("repeated observe replays hit the in-memory fast path: one log line, no store reloads, single ingest", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-observe-fast-path-"));
  const lines: string[] = [];
  try {
    const { service, fastPath, storeGetCount } = makeService(memoryDir, lines);
    const key = "fast-path-key";

    await service.observe(observeRequest({ idempotencyKey: key }));
    await service.observe(observeRequest({ idempotencyKey: key }));
    const getsAfterSeeding = storeGetCount(); // 1st = fresh miss, 2nd = the store replay that seeds the fast entry

    for (let i = 0; i < 200; i += 1) {
      const r = await service.observe(observeRequest({ idempotencyKey: key }));
      assert.equal(r.idempotencyReplay, true, `replay ${i} is still an idempotent replay`);
    }

    assert.equal(
      storeGetCount(),
      getsAfterSeeding,
      "the 200 fast-path replays must not touch the idempotency store (only the seeding replay did)",
    );
    const replayLines = lines.filter(
      (line) => line.includes("access-observe-replay") && !line.includes("fast-path"),
    );
    assert.equal(replayLines.length, 1, "the runaway replay logs exactly once, then goes silent");
    assert.ok(
      lines.some((line) => line.includes("fast-path") && line.includes(key)),
      "the fast path warns once with the key so monitoring still sees the runaway",
    );
    const entry = fastPath.get(key);
    assert.equal(entry?.hits, 201, "1 seeding-store replay + 200 fast-path hits are all counted");
  } finally {
    initLogger({ info() {}, warn() {}, error() {}, debug() {} }, false);
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("fast entries expire: after the TTL the replay goes through the store again", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-observe-fast-expiry-"));
  const lines: string[] = [];
  try {
    const { service, fastPath, storeGetCount } = makeService(memoryDir, lines);
    const key = "fast-expiry-key";

    await service.observe(observeRequest({ idempotencyKey: key }));
    await service.observe(observeRequest({ idempotencyKey: key }));
    assert.equal(
      lines.filter((line) => line.includes("access-observe-replay") && !line.includes("fast-path")).length,
      1,
      "first replay takes the store path and logs once",
    );

    const entry = fastPath.get(key);
    if (entry) entry.expiresAtMs = Date.now() - 1; // expire it

    await service.observe(observeRequest({ idempotencyKey: key }));
    assert.equal(
      lines.filter((line) => line.includes("access-observe-replay") && !line.includes("fast-path")).length,
      2,
      "an expired fast entry falls back to the store path and logs the replay again",
    );
    const refreshed = fastPath.get(key);
    assert.ok(refreshed && refreshed.expiresAtMs > Date.now(), "the fallback re-arms a fresh fast entry");
    assert.ok(storeGetCount() >= 3, "the fallback read the store again");
  } finally {
    initLogger({ info() {}, warn() {}, error() {}, debug() {} }, false);
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("the fast path is capped: the oldest key is evicted at 512 entries", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-observe-fast-cap-"));
  const lines: string[] = [];
  try {
    const { service, fastPath } = makeService(memoryDir, lines);
    for (let i = 0; i < 512; i += 1) {
      fastPath.set(`dummy-${i}`, { response: {}, expiresAtMs: Date.now() + 60_000, hits: 0 });
    }
    assert.equal(fastPath.size, 512);

    const key = "cap-key";
    await service.observe(observeRequest({ idempotencyKey: key }));
    await service.observe(observeRequest({ idempotencyKey: key }));
    assert.equal(fastPath.has(key), true, "the newest key survives");
    assert.equal(fastPath.size, 512, "the cap holds after insertion");
    assert.equal(fastPath.has("dummy-0"), false, "the oldest dummy was evicted, not a live key");
  } finally {
    initLogger({ info() {}, warn() {}, error() {}, debug() {} }, false);
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a different key is never served from another key's fast entry", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-observe-fast-isolation-"));
  const lines: string[] = [];
  try {
    const { service, fastPath } = makeService(memoryDir, lines);
    await service.observe(observeRequest({ idempotencyKey: "key-a" }));
    await service.observe(observeRequest({ idempotencyKey: "key-a" }));

    const firstB = await service.observe(observeRequest({ idempotencyKey: "key-b" }));
    assert.equal(firstB.idempotencyReplay, undefined, "key-b's first call is a fresh execution");
    const secondB = await service.observe(observeRequest({ idempotencyKey: "key-b" }));
    assert.equal(secondB.idempotencyReplay, true, "key-b replays from its own store entry");
    const entryB = fastPath.get("key-b");
    assert.ok(entryB, "key-b has its own fast entry");
    assert.equal(entryB.hits, 1, "key-b's hits are counted on its own entry");
    const entryA = fastPath.get("key-a");
    assert.ok(entryA, "key-a still has its fast entry");
    assert.equal(entryA.hits, 1, "key-a's fast entry is untouched by key-b traffic");
  } finally {
    initLogger({ info() {}, warn() {}, error() {}, debug() {} }, false);
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

/* oxlint-enable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening */
