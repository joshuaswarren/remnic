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
import type { PluginConfig } from "./types.js";

interface FastEntry {
  response: unknown;
  expiresAtMs: number;
  hits: number;
}

/** Test seam: observeReplayFastPath is a compiler-private field; the cast is
 *  the documented escape for reading test-observable state — no runtime check
 *  is meaningful for a field hidden from the type system by design. */
function fastMap(service: EngramAccessService): Map<string, FastEntry> {
  return (service as unknown as { observeReplayFastPath: Map<string, FastEntry> }).observeReplayFastPath;
}

function makeOrch(memoryDir: string) {
  const config = {
    namespacesEnabled: true,
    defaultNamespace: "default",
    sharedNamespace: "shared",
    namespacePolicies: [
      { name: "pi-geek", readPrincipals: ["pi-geek"], writePrincipals: ["pi-geek"] },
    ],
    codingMode: { projectScope: true },
    memoryDir,
    objectiveStateMemoryEnabled: false,
    objectiveStateSnapshotWritesEnabled: false,
    principalFromSessionKeyMode: "prefix",
    principalFromSessionKeyRules: [{ match: "pi-geek:", principal: "pi-geek" }],
    recallCrossNamespaceBudgetEnabled: false,
    recallCrossNamespaceBudgetWindowMs: 60_000,
    recallCrossNamespaceBudgetSoftLimit: 10,
    recallCrossNamespaceBudgetHardLimit: 30,
  } as unknown as PluginConfig;
  const orch = {
    config,
    getCodingContextForSession: (_sk: string | undefined) => null,
    setCodingContextForSession: (_sk: string | undefined, _ctx: unknown) => {},
    applyCodingNamespaceOverlay: (_sk: string | undefined, base: string) => base,
    getStorage: async (ns: string) => ({ dir: join(memoryDir, "storage", ns) }),
    lcmEngine: { enabled: false, enqueueObserveMessages: () => {} },
    ingestReplayBatch: async () => {},
  };
  return orch as unknown as Orchestrator;
}

function makeService(memoryDir: string, lines: string[]): EngramAccessService {
  initLogger(
    { info: (msg: string) => lines.push(msg), warn: (msg: string) => lines.push(`WARN ${msg}`), error() {}, debug() {} },
    false,
    { timestamps: false },
  );
  return new EngramAccessService(makeOrch(memoryDir) as never);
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
    const service = makeService(memoryDir, lines);
    const key = "fast-path-key";
    const store = (service as unknown as { idempotency: { get: (...a: unknown[]) => Promise<unknown> } }).idempotency;
    let storeGets = 0;
    const originalGet = store.get.bind(store);
    store.get = ((...args: unknown[]) => {
      storeGets += 1;
      return originalGet(...(args as []));
    }) as typeof store.get;

    await service.observe(observeRequest({ idempotencyKey: key }));
    await service.observe(observeRequest({ idempotencyKey: key }));
    const firstStoreGets = storeGets; // 1st = fresh miss, 2nd = the store replay that seeds the fast entry

    for (let i = 0; i < 200; i += 1) {
      const r = await service.observe(observeRequest({ idempotencyKey: key }));
      assert.equal(r.idempotencyReplay, true, `replay ${i} is still an idempotent replay`);
    }

    assert.equal(
      storeGets,
      firstStoreGets,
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
    const entry = fastMap(service).get(key);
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
    const service = makeService(memoryDir, lines);
    const key = "fast-expiry-key";

    await service.observe(observeRequest({ idempotencyKey: key }));
    await service.observe(observeRequest({ idempotencyKey: key }));
    assert.equal(
      lines.filter((line) => line.includes("access-observe-replay")).length,
      1,
      "first replay takes the store path and logs once",
    );

    const entry = fastMap(service).get(key);
    if (entry) entry.expiresAtMs = Date.now() - 1; // expire it

    await service.observe(observeRequest({ idempotencyKey: key }));
    assert.equal(
      lines.filter((line) => line.includes("access-observe-replay")).length,
      2,
      "an expired fast entry falls back to the store path and logs the replay again",
    );
    const refreshed = fastMap(service).get(key);
    assert.ok(refreshed && refreshed.expiresAtMs > Date.now(), "the fallback re-arms a fresh fast entry");
  } finally {
    initLogger({ info() {}, warn() {}, error() {}, debug() {} }, false);
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("the fast path is capped: the oldest key is evicted at 512 entries", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-observe-fast-cap-"));
  const lines: string[] = [];
  try {
    const service = makeService(memoryDir, lines);
    const map = fastMap(service);
    for (let i = 0; i < 512; i += 1) {
      map.set(`dummy-${i}`, { response: {}, expiresAtMs: Date.now() + 60_000, hits: 0 });
    }
    assert.equal(map.size, 512);

    const key = "cap-key";
    await service.observe(observeRequest({ idempotencyKey: key }));
    await service.observe(observeRequest({ idempotencyKey: key }));
    assert.equal(map.has(key), true, "the newest key survives");
    assert.equal(map.size, 512, "the cap holds after insertion");
    assert.equal(map.has("dummy-0"), false, "the oldest dummy was evicted, not a live key");
  } finally {
    initLogger({ info() {}, warn() {}, error() {}, debug() {} }, false);
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a different key is never served from another key's fast entry", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-observe-fast-isolation-"));
  const lines: string[] = [];
  try {
    const service = makeService(memoryDir, lines);
    await service.observe(observeRequest({ idempotencyKey: "key-a" }));
    await service.observe(observeRequest({ idempotencyKey: "key-a" }));

    const firstB = await service.observe(observeRequest({ idempotencyKey: "key-b" }));
    assert.equal(firstB.idempotencyReplay, undefined, "key-b's first call is a fresh execution");
    const secondB = await service.observe(observeRequest({ idempotencyKey: "key-b" }));
    assert.equal(secondB.idempotencyReplay, true, "key-b replays from its own store entry");
    const entryB = fastMap(service).get("key-b");
    assert.ok(entryB, "key-b has its own fast entry");
    assert.equal(entryB.hits, 1, "key-b's hits are counted on its own entry");
    const entryA = fastMap(service).get("key-a");
    assert.ok(entryA, "key-a still has its fast entry");
    assert.equal(entryA.hits, 1, "key-a's fast entry is untouched by key-b traffic");
  } finally {
    initLogger({ info() {}, warn() {}, error() {}, debug() {} }, false);
    rmSync(memoryDir, { recursive: true, force: true });
  }
});
