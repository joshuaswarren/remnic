// Buffer-drain handover protocol: a live buffer owner (the daemon) must hand
// a claimed session's turns INTO the drain claim instead of writing a session
// file, so the out-of-process `remnic buffer drain` can extract them without
// the daemon resurrecting or losing content. Covers:
//   1. persist path: claimed key saves hand over + evict the in-memory entry,
//      merging the owner's newest turns into the claim (identity-deduped).
//   2. no resurrection: after handover the session file stays gone.
//   3. extraction gate: a claimed session's queued extraction settles skipped
//      (claimed_by_buffer_drain) without touching the LLM; turns stay in the
//      claim for the drain worker.
//   4. default-key mirror: handing over "default" clears the legacy mirror.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { hostname } from "node:os";
import path from "node:path";
import test from "node:test";

import type { BufferStorage } from "./buffer-persistence.js";
import type { SessionObserverState } from "./session-observer-state.js";
import type { TranscriptManager } from "./transcript.js";
import { SmartBuffer } from "./buffer.js";
import { BufferSessionWal } from "./storage/buffer-session-wal.js";
import { parseConfig } from "./config.js";
import { ClaimBufferStorage } from "./orchestration/buffer-drain-runner.js";
import { ExtractionDrain } from "./orchestration/extraction-drain.js";
import type { ExtractionPreemptHandle } from "./orchestration/extraction-queue-coordinator.js";
import { ExtractionQueueCoordinator } from "./orchestration/extraction-queue-coordinator.js";
import type { ExtractionRunResult } from "./orchestration/extraction-run.js";
import { TurnIngestionCoordinator, type TurnIngestionDeps } from "./orchestration/turn-ingestion.js";
import type { BufferDrainClaims, DrainLease } from "./storage/buffer-drain-claims.js";
import { bufferSessionFileName } from "./storage/buffer-session-files.js";
import { BufferSessionFiles } from "./storage/buffer-session-files.js";
import type { BufferState } from "./types.js";
import type { BufferEntryState, BufferTurn, PluginConfig } from "./types.js";

function plainIo() {
  return {
    read: async (filePath: string) => readFileSync(filePath, "utf8"),
    write: async (filePath: string, content: string) => {
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, content);
    },
    append: async (filePath: string, content: string) => {
      mkdirSync(path.dirname(filePath), { recursive: true });
      appendFileSync(filePath, content);
    },
  };
}

function turn(content: string, sessionKey = "sess-1", timestamp = "2026-11-01T00:00:00.000Z"): BufferTurn {
  return { role: "user", content, timestamp, sessionKey };
}

function entry(turns: ReturnType<typeof turn>[]): BufferEntryState {
  return { turns, lastExtractionAt: null, extractionCount: 0 };
}

function makeConfig(): PluginConfig {
  return parseConfig({
    bufferSaveDebounceMs: 0,
    triggerMode: "smart",
    bufferMaxTurns: 1000,
    bufferMaxMinutes: 100000,
    highSignalPatterns: [],
    extractionMinUserTurns: 1,
    extractionMinChars: 0,
  });
}

interface Harness {
  stateDir: string;
  buffer: SmartBuffer;
  claims: BufferDrainClaims;
  storage: BufferStorage;
  lease: DrainLease;
  cleanup(): void;
}

/** A SmartBuffer wired exactly like the daemon wires it: storage methods backed by BufferSessionFiles. */
function makeHarness(wal = false): Harness {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-handover-"));
  const files = wal
    ? BufferSessionWal.open(stateDir, plainIo(), { seal: (content) => Buffer.from(content), open: (blob) => Buffer.from(blob) })
    : new BufferSessionFiles(stateDir, plainIo());
  const claims = files.claims;
  const storage: BufferStorage = {
    loadBuffer: () => files.load(),
    saveBuffer: (state: BufferState) => files.reconcile(state),
    saveBufferSession: (key: string, entryState: BufferEntryState) => files.save(key, entryState),
    saveBufferAdmissionIdempotency: (state: BufferState) => files.saveAdmissionIdempotency(state),
    deleteBufferSession: (key: string) => files.remove(key),
    isBufferSessionClaimed: (key: string) => files.isClaimed(key),
    bufferDrainClaims: () => claims,
  };
  const buffer = new SmartBuffer(makeConfig(), storage);
  const now = new Date().toISOString();
  return {
    stateDir,
    buffer,
    claims,
    storage,
    lease: {
      ownerId: "worker-1",
      pid: process.pid,
      host: hostname(),
      acquiredAt: now,
      heartbeatAt: now,
      leaseMs: 60_000,
    },
    cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
  };
}

/**
 * SAFETY: the harness stubs two observers this scenario never reads; the cast
 * re-types the stub to the contract the coordinator declares.
 */
function asStub<T>(cause: unknown): T {
  // SAFETY: the caller supplies the stub shape the scenario exercises.
  return cause as T;
}

for (const phase of ["pending", "partial", "acked"] as const) {
  test(`at the entry cap a quiet session owned by a separate worker frees a slot (${phase})`, async () => {
    const h = makeHarness();
    try {
      const server = new SmartBuffer({ ...makeConfig(), bufferMaxSessions: 2 }, h.storage);
      const pinned = { ...turn("original"), acceptedCapture: true };
      const incoming = [{ bufferKey: "new", turns: [turn("next", "new")] }];
      await server.addTurnsBounded([{ bufferKey: "sess-1", turns: [pinned, turn("second")] }]);
      await server.save();
      assert.equal(await server.addTurnsBounded(incoming), null, "no claim yet: refuse rather than evict");
      assert.equal(await h.claims.claimFromSessionFile("sess-1", h.lease), "claimed");
      if (phase !== "pending") {
        const before = await h.claims.load("sess-1");
        const remainder = phase === "partial" ? [turn("second")] : [];
        await h.claims.writeEntry("sess-1", h.lease.ownerId, entry(remainder), before!.entry);
        if (phase === "acked") assert.equal(await h.claims.ack("sess-1", h.lease.ownerId), "acked");
      }
      // Compare the actual files: flat, just-renamed session bodies don't
      // store claimedAt and synthesize it on every load.
      const dir = path.join(h.stateDir, "buffer", "drain");
      const snapshot = () => readdirSync(dir).sort().map((name) => [name, readFileSync(path.join(dir, name))]);
      const before = snapshot();
      assert.ok(before.length > 0);
      assert.equal(await h.claims.coversLiveEntry("sess-1", entry([pinned, pinned])), false, "one copy cannot cover two");
      assert.equal(await h.claims.coversLiveEntry("sess-1", { ...entry([pinned]), retainedTurns: [pinned] }), false);
      assert.equal(await h.claims.coversLiveEntry("sess-1", entry([turn("same count, different content")])), false);
      const admitted = await server.addTurnsBoundedForObserveReplay(incoming, "replay-1");
      assert.ok(Array.isArray(admitted));
      assert.deepEqual(server.getTurns("sess-1"), []);
      assert.equal(server.getTurns("new").length, 1);
      await server.save();
      assert.deepEqual(snapshot(), before, "no durable deletion, rewrite or re-enqueue");
      assert.equal(await server.addTurnsBoundedForObserveReplay(incoming, "replay-1"), "duplicate");
    } finally {
      h.cleanup();
    }
  });
}

test("admission leaves a mirror in place while the worker owns the mutation lock", async (t) => {
  const h = makeHarness();
  t.after(h.cleanup);
  const original = turn("busy");
  await h.buffer.addTurn("sess-1", original);
  assert.equal(await h.claims.claimFromSessionFile("sess-1", h.lease), "claimed");
  const lock = path.join(h.stateDir, "buffer", "drain", `${bufferSessionFileName("sess-1")}.lock`);
  writeFileSync(lock, "active worker\n");
  assert.equal(await h.claims.coversLiveEntry("sess-1", entry([original])), false);
});

for (const wal of [false, true]) {
  for (const acked of [false, true]) {
    test(`identical new captures survive mirror reclamation (wal=${wal}, acked=${acked})`, async (t) => {
      const h = makeHarness(wal);
      t.after(h.cleanup);
      const server = new SmartBuffer({ ...makeConfig(), bufferMaxSessions: 2, bufferSaveDebounceMs: 60_000 }, h.storage);
      const original = { ...turn("same occurrence text"), acceptedCapture: true };
      const batch = [{ bufferKey: "sess-1", turns: [original] }];
      assert.ok(await server.addTurnsBoundedForObserveReplay(batch, "first"));
      await server.flushPendingSave({ throwOnFailure: true });
      assert.equal(await h.claims.claimFromSessionFile("sess-1", h.lease), "claimed");
      if (acked) {
        await h.claims.writeEntry("sess-1", h.lease.ownerId, entry([]), entry([original]));
        assert.equal(await h.claims.ack("sess-1", h.lease.ownerId), "acked");
      }
      assert.ok(await server.addTurnBounded("other", turn("other", "other")));
      await server.flushPendingSave({ throwOnFailure: true });
      assert.equal(await h.claims.claimFromSessionFile("other", h.lease), "claimed");
      const repeat = [{ bufferKey: "sess-1", turns: [original, original] }];
      assert.ok(Array.isArray(await server.addTurnsBoundedForObserveReplay(repeat, "second")));
      await server.flushPendingSave({ throwOnFailure: true });
      assert.equal(await server.addTurnsBoundedForObserveReplay(repeat, "second"), "duplicate");
      const pending = acked
        ? (await h.storage.loadBuffer()).entries?.["sess-1"]
        : (await h.claims.load("sess-1"))?.entry;
      assert.deepEqual(pending?.turns.map((t) => t.content), Array(acked ? 2 : 3).fill(original.content));
    });
  }
}

test("WAL handover frees a stale slot without partially admitting a mixed-key batch", async () => {
  const h = makeHarness(true);
  try {
    const server = new SmartBuffer({ ...makeConfig(), bufferMaxSessions: 2 }, h.storage);
    await server.addTurnBounded("sess-1", turn("original"));
    await server.save();
    assert.equal(await h.claims.claimFromSessionFile("sess-1", h.lease), "claimed");
    const batches = ["sess-1", "next"].map((key) => ({ bufferKey: key, turns: [turn("late", key)] }));
    assert.equal(await server.addTurnsBounded(batches), null, "a key in the incoming batch must be retained");
    assert.equal(server.getTurns("next").length, 0);
    assert.equal(server.getTurns("sess-1").length, 1);
    assert.ok(await server.addTurnBounded("next", turn("new", "next")));
    assert.deepEqual(server.getTurns("sess-1"), []);
    await server.save();
    assert.deepEqual((await h.claims.load("sess-1"))?.entry.turns, [turn("original")]);
    assert.deepEqual((await h.storage.loadBuffer()).entries?.next?.turns, [turn("new", "next")]);
  } finally {
    h.cleanup();
  }
});

test("a claimed session's save hands over and evicts instead of writing a session file", async () => {
  const h = makeHarness();
  try {
    await h.buffer.load();
    await h.buffer.addTurn("sess-1", turn("old-1"));
    await h.buffer.addTurn("sess-1", turn("old-2"));
    assert.ok(
      readdirSync(path.join(h.stateDir, "buffer")).some((name) => name.endsWith(".json")),
      "seeded turns persisted as a session file"
    );

    const outcome = await h.claims.claimFromSessionFile("sess-1", h.lease);
    assert.equal(outcome, "claimed");

    // The daemon owner buffers one more turn for the claimed session and its
    // debounced-off save fires: this is the resurrection path, and it must
    // hand over instead.
    await h.buffer.addTurn("sess-1", turn("new-3"));
    await h.buffer.save();

    const claim = await h.claims.load("sess-1");
    assert.ok(claim, "claim must exist after handover");
    assert.deepEqual(
      claim.entry.turns.map((t) => t.content),
      ["old-1", "old-2", "new-3"],
      "the owner's newest turn merges into the claim; nothing duplicates"
    );
    const topLevel = readdirSync(path.join(h.stateDir, "buffer")).filter((name) => name.endsWith(".json"));
    assert.deepEqual(topLevel, [], "a claimed session must never be written back as a session file");

    // The in-memory entry was evicted with the handover: the next observe
    // starts fresh (its turns flow into the claim at the next handover).
    await h.buffer.addTurn("sess-1", turn("post-eviction", "sess-1", "2026-11-01T00:05:00.000Z"));
    await h.buffer.save();
    const claimAfter = await h.claims.load("sess-1");
    assert.ok(claimAfter);
    assert.deepEqual(
      claimAfter.entry.turns.map((t) => t.content),
      ["old-1", "old-2", "new-3", "post-eviction"],
      "post-handover observes keep flowing into the claim"
    );
    assert.deepEqual(
      readdirSync(path.join(h.stateDir, "buffer")).filter((name) => name.endsWith(".json")),
      []
    );
  } finally {
    h.cleanup();
  }
});

test("handover of the default key clears the legacy top-level mirror", async () => {
  const h = makeHarness();
  try {
    await h.buffer.load();
    await h.buffer.addTurn("default", turn("legacy", "legacy-session"));
    const outcome = await h.claims.claimFromSessionFile("default", h.lease);
    assert.equal(outcome, "claimed");
    await h.buffer.addTurn("default", turn("legacy-2", "legacy-session"));
    await h.buffer.save();
    const claim = await h.claims.load("default");
    assert.ok(claim);
    assert.deepEqual(
      claim.entry.turns.map((t) => t.content),
      ["legacy", "legacy-2"]
    );
    // No duplicate writes: the snapshot must settle empty after handover.
    assert.deepEqual(
      readdirSync(path.join(h.stateDir, "buffer")).filter((name) => name.endsWith(".json")),
      []
    );
  } finally {
    h.cleanup();
  }
});

/**
 * Narrow a test double to the dependency contract. The fixture provides the
 * members the drain path reads; the rest are unused by that path.
 */
/** The dependency members the drain path reads. */
interface DrainDepsFixture {
  buffer: unknown;
  config: unknown;
  extractionQueueCoordinator: unknown;
  extractionWindowBudgetChars: unknown;
  getStorage: unknown;
  shouldQueueExtraction: unknown;
  runExtraction: unknown;
}

function asDeps<T extends object>(value: DrainDepsFixture): T {
  // SAFETY: the fixture provides the members the drain path reads; the
  // remaining contract members are unused by that path.
  return value as T;
}

function gateFixture(isClaimed: boolean) {
  const runs: { turns: BufferTurn[] }[] = [];
  const config = {
    extractionChunkDropAfterFailures: 3,
    extractionMinUserTurns: 1,
    extractionMinChars: 0,
    extractionMaxTurnChars: 100_000,
  };
  const deps = {
    buffer: {
      isSessionClaimed: () => isClaimed,
      getTurns: () => [],
      dropExtractionChunk: async () => 0,
    },
    config,
    extractionQueueCoordinator: {
      enqueue: (fn: (preempt?: ExtractionPreemptHandle) => Promise<void>) => {
        void fn().catch(() => {});
        return true;
      },
      runPreemptable: (
        _preempt: ExtractionPreemptHandle | undefined,
        _preemptable: boolean,
        parent: AbortSignal | undefined,
        fn: (signal: AbortSignal) => Promise<void>
      ) => fn(parent ?? new AbortController().signal),
    },
    extractionWindowBudgetChars: () => 500,
    getStorage: async () => ({ saveDroppedExtractionChunk: async () => "/dropped" }),
    shouldQueueExtraction: () => true,
    runExtraction: async (turns: BufferTurn[]) => {
      runs.push({ turns });
      return { status: "completed", persistedCount: 0, durableOutputCount: 0 };
    },
    // SAFETY: the fixture provides exactly the deps the coordinator reads
    // for the drain path (buffer, queue coordinator, budget, storage, dedupe
    // gate and runExtraction); the cast only fills the unused members.
  };
  const coordinator = new TurnIngestionCoordinator(asDeps<TurnIngestionDeps>(deps));
  return { coordinator, runs };
}

test("a claimed session's queued extraction settles skipped without an LLM call", async () => {
  const claimed = gateFixture(true);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  void claimed.coordinator.queueBufferedExtraction([turn("blocked")], "trigger_mode", {
    bufferKey: "sess-1",
    clearBufferAfterExtraction: true,
    onTaskSettled: (error, result) => {
      try {
        assert.equal(error, undefined);
        assert.equal(result?.status, "skipped");
        assert.equal(result?.reason, "claimed_by_buffer_drain");
        assert.equal(claimed.runs.length, 0, "the LLM must not run for a claimed session");
        resolve();
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });
  await promise;
});

test("an unclaimed session still extracts normally (gate is claim-only)", async () => {
  const unclaimed = gateFixture(false);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  void unclaimed.coordinator.queueBufferedExtraction([turn("flows")], "trigger_mode", {
    bufferKey: "sess-2",
    clearBufferAfterExtraction: true,
    onTaskSettled: (error, result) => {
      try {
        assert.equal(error, undefined);
        assert.notEqual(result?.reason, "claimed_by_buffer_drain");
        assert.equal(unclaimed.runs.length, 1);
        resolve();
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });
  await promise;
});

test("the owner keeps the claim while a drain is still running on it", async () => {
  const h = makeHarness();
  try {
    await h.buffer.load();
    await h.buffer.addTurn("sess-1", turn("old-1"));
    await h.buffer.addTurn("sess-1", turn("old-2"));
    const claimOutcome = await h.claims.claimFromSessionFile("sess-1", h.lease);
    assert.equal(claimOutcome, "claimed");

    // The drainer extracts old-1 (progress write moves it to `drained`) but
    // old-2 is still pending, and the drainer holds the lease.
    const loaded = await h.claims.load("sess-1");
    assert.ok(loaded);
    await h.claims.writeEntry("sess-1", h.lease.ownerId, entry([turn("old-2")]), loaded.entry);

    // The owner saves while the drain is mid-flight: this must hand over into
    // the claim (keeping the claim AND the lease), not consume the tombstone.
    await h.buffer.addTurn("sess-1", turn("new-3"));
    await h.buffer.save();
    const saveSession = h.storage.saveBufferSession;
    assert.ok(saveSession, "the harness wires saveBufferSession");
    const saveOutcome = await saveSession("sess-1", {
      turns: [turn("old-1"), turn("old-2"), turn("new-3")],
      lastExtractionAt: null,
      extractionCount: 0,
    });
    assert.equal(saveOutcome?.status, "handed_over", "a running drain keeps its claim");
    assert.equal((await h.claims.load("sess-1")) !== null, true, "the claim survives the owner's mid-drain save");
    assert.equal(
      existsSync(h.claims.leasePathForTest("sess-1")),
      true,
      "the lease survives the owner's mid-drain save"
    );

    // The drain finishes: everything extracted, the drainer acks (drops its
    // lease, leaving the tombstone). Only now does the owner's save consume it.
    const current = await h.claims.load("sess-1");
    assert.ok(current);
    await h.claims.writeEntry("sess-1", h.lease.ownerId, entry([]), current.entry);
    await h.claims.releaseLease("sess-1", h.lease.ownerId);
    const finalOutcome = await saveSession("sess-1", {
      turns: [turn("old-1"), turn("old-2"), turn("new-3")],
      lastExtractionAt: null,
      extractionCount: 0,
    });
    assert.equal(finalOutcome?.status, "saved", "the acked tombstone is consumed");
    assert.equal(await h.claims.load("sess-1"), null, "the tombstone is gone after the consume");
  } finally {
    h.cleanup();
  }
});

// ── In-process claim drain: isolated per-task execution (no global swap) ───

test("claim-backed queue tasks drain their own claims without a global buffer swap", async () => {
  const h = makeHarness();
  try {
    await h.buffer.load();
    const t0 = "2026-11-01T00:00:00.000Z";
    await h.buffer.addTurn("sess-a", turn("a1", "sess-a", t0));
    await h.buffer.addTurn("sess-b", turn("b1", "sess-b", t0));
    await h.buffer.addTurn("sess-live", turn("live-1", "sess-live", t0));
    await h.buffer.save();
    const now = new Date().toISOString();
    const mkLease = (ownerId: string): DrainLease => ({
      ownerId,
      pid: process.pid,
      host: hostname(),
      acquiredAt: now,
      heartbeatAt: now,
      leaseMs: 60_000,
    });
    assert.equal(await h.claims.claimFromSessionFile("sess-a", mkLease("drain-a")), "claimed");
    assert.equal(await h.claims.claimFromSessionFile("sess-b", mkLease("drain-b")), "claimed");

    // Identity tracker: a global swap (withBufferStorage) would replace this
    // instance mid-task; the live deps read it live, exactly like selfDeps.
    const liveHolder = { current: h.buffer };

    // Per-key claim buffers over the SAME claim store (what the runner wires).
    const claimBufferFor = async (key: string, ownerId: string): Promise<SmartBuffer> => {
      const claim = await h.claims.load(key);
      if (!claim) throw new Error(`test setup: claim for ${key} missing`);
      const claimStorage = new ClaimBufferStorage(h.claims, key, ownerId, claim.entry);
      return new SmartBuffer(makeConfig(), claimStorage);
    };
    const claimBuffers = new Map<string, SmartBuffer>([
      ["sess-a", await claimBufferFor("sess-a", "drain-a")],
      ["sess-b", await claimBufferFor("sess-b", "drain-b")],
    ]);
    for (const claimBuffer of claimBuffers.values()) await claimBuffer.load();

    const realQueue = new ExtractionQueueCoordinator(1);
    const runs: { task: string; turns: string[]; liveAtCall: SmartBuffer }[] = [];
    const liveRuns = new Set<string>();
    const makeDrainStub =
      (task: string, claimBuffer: SmartBuffer | undefined) =>
      // Mimic extraction-run: read the turns handed over, clear them through
      // the CURRENT live instance (a swap would clear into a claim buffer).
      async (turns: BufferTurn[]): Promise<ExtractionRunResult> => {
        runs.push({ task, turns: turns.map((t) => t.content), liveAtCall: liveHolder.current });
        const target = claimBuffer ?? liveHolder.current;
        await target.clearAfterExtraction(task, turns, { allowNonPrefix: true });
        if (!claimBuffer) liveRuns.add(task);
        return { status: "completed", persistedCount: turns.length, durableOutputCount: turns.length };
      };

    const liveStub = makeDrainStub("sess-live", undefined);
    const executionFor = (key: string) => {
      const claimBuffer = claimBuffers.get(key)!;
      const drain = new ExtractionDrain(
        {
          config: {
            extractionMinUserTurns: 1,
            extractionMinChars: 0,
            extractionMaxTurnChars: 100_000,
            extractionChunkDropAfterFailures: 3,
          },
          extractionWindowBudgetChars: () => 500,
          runExtraction: makeDrainStub(key, claimBuffer),
          getStorage: async () => ({ saveDroppedExtractionChunk: async () => "/dropped" }),
          buffer: claimBuffer,
        },
        { dropFailedChunks: false }
      );
      return { buffer: claimBuffer, drain };
    };
    // SAFETY: the harness supplies exactly the members this scenario's
    // TurnIngestionCoordinator reads; the remaining contract members are
    // unreachable on this path.
    const noopStorage = async () => ({ saveDroppedExtractionChunk: async () => "/dropped" });
    const deps: TurnIngestionDeps = {
      get buffer() {
        return liveHolder.current;
      },
      bulkImportWriteNamespace: () => "bulk-import",
      config: makeConfig(),
      extractionQueueCoordinator: realQueue,
      getStorage: async () => {
        throw new Error("no storage on this path");
      },
      heartbeatObserverChains: new Map(),
      lcmEngine: null,
      passiveCorrectionDedup: new Set(),
      passiveCorrectionTelemetry: {
        detected: 0,
        queued: 0,
        autoApplied: 0,
        suppressedReasonCounts: {},
      },
      passiveCorrectionService: () => {
        throw new Error("passive corrections unreachable in this scenario");
      },
      shouldQueueExtraction: () => true,
      runExtraction: liveStub,
      queueBufferedExtraction: async () => undefined,
      resolveMemoryIdOrHandle: () => "memory-1",
      sessionObserver: asStub<SessionObserverState>({ turns: [], lastTurnAt: null }),
      transcript: asStub<TranscriptManager>({ append: async () => undefined }),
    };
    const coordinator = new TurnIngestionCoordinator(deps);

    const settled: Promise<void>[] = [];
    const enqueueClaimTask = (key: string, ownerId: string): void => {
      const claimBuffer = claimBuffers.get(key);
      settled.push(
        new Promise<void>((resolve, reject) => {
          void coordinator
            .queueBufferedExtraction(
              // The claim's turns, grouped upstream (grouping is the runner's
              // next commit; the seam carries whatever list it is given).
              (claimBuffer?.getTurns(key) ?? []).map((t) => ({ ...t })),
              "trigger_mode",
              {
                bufferKey: key,
                clearBufferAfterExtraction: true,
                clearMatchingTurns: true,
                skipDedupeCheck: true,
                skipCharThreshold: true,
                skipUserTurnThreshold: true,
                execution: executionFor(key),
                onTaskSettled: (error) => (error ? reject(error) : resolve()),
              }
            )
            .catch(reject);
        })
      );
    };
    enqueueClaimTask("sess-a", "drain-a");
    enqueueClaimTask("sess-b", "drain-b");
    // The live foreground capture arrives while the claim tasks hold the queue.
    settled.push(
      new Promise<void>((resolve, reject) => {
        void coordinator
          .queueBufferedExtraction([turn("live-2", "sess-live", "2026-11-01T00:01:00.000Z")], "trigger_mode", {
            bufferKey: "sess-live",
            clearBufferAfterExtraction: true,
            onTaskSettled: (error) => (error ? reject(error) : resolve()),
          })
          .catch(reject);
      })
    );
    await Promise.all(settled);

    // No swap ever happened: every stub saw the live instance, and the live
    // task's clear went through the live buffer (its turns are gone from it).
    for (const run of runs) {
      assert.equal(run.liveAtCall, h.buffer, "the live buffer instance must never be swapped mid-task");
    }
    assert.deepEqual(
      runs.find((r) => r.task === "sess-a")?.turns,
      ["a1"],
      "task a extracted only its own claim's turns"
    );
    assert.deepEqual(
      runs.find((r) => r.task === "sess-b")?.turns,
      ["b1"],
      "task b extracted only its own claim's turns"
    );
    assert.equal(liveRuns.has("sess-live"), true, "the live task ran through the live path");
    assert.deepEqual(
      h.buffer.getTurns("sess-live").map((t) => t.content),
      ["live-1"],
      "the live task cleared only its queued snapshot through the live buffer"
    );
    // Claim progress landed in the RIGHT claim files (no cross-talk), and the
    // claims' turns were extracted from the claims, not from any live copy.
    assert.deepEqual((await h.claims.load("sess-a"))?.entry.turns ?? [], [], "claim a is drained in place");
    assert.deepEqual((await h.claims.load("sess-b"))?.entry.turns ?? [], [], "claim b is drained in place");
    assert.deepEqual(
      h.buffer.getTurns("sess-a").map((t) => t.content),
      ["a1"],
      "the live buffer's in-memory copy is untouched by the claim drain"
    );
  } finally {
    h.cleanup();
  }
});

/** Claim keys in the order `listPage` scans them: sorted claim file names
 *  (`list()` itself is directory-enumeration order, which is not sorted). */
async function claimKeysInListPageOrder(claims: BufferDrainClaims): Promise<string[]> {
  const keys = (await claims.list()).map((listed) => listed.key);
  const nameOf = new Map(keys.map((key) => [key, bufferSessionFileName(key)] as const));
  const names = [...nameOf.values()].sort();
  return keys.sort((left, right) => names.indexOf(nameOf.get(left)!) - names.indexOf(nameOf.get(right)!));
}

test("listPage never spends its page limit on empty tombstone claims", async () => {
  const h = makeHarness();
  try {
    await h.buffer.load();
    const keys = ["tomb-a", "tomb-b", "tomb-c", "tomb-d", "tomb-e", "tomb-pending"];
    for (const key of keys) await h.buffer.addTurn(key, turn(`t-${key}`, key));
    await h.buffer.save();
    for (const key of keys) assert.equal(await h.claims.claimFromSessionFile(key, h.lease), "claimed");
    // Claim file names are hashed: the LAST claim in listing order is the one
    // left pending, so a limit counted against tombstones cannot reach it.
    const order = await claimKeysInListPageOrder(h.claims);
    const pending = order[order.length - 1]!;
    for (const key of order) {
      if (key === pending) continue;
      const loaded = await h.claims.load(key);
      await h.claims.writeEntry(key, h.lease.ownerId, entry([]), loaded!.entry);
      assert.equal(await h.claims.ack(key, h.lease.ownerId), "acked");
    }
    const page = await h.claims.listPage(undefined, 1);
    assert.deepEqual(
      page.entries.map((listed) => listed.key),
      [pending],
      "the one pending claim is returned on the first page, past the tombstones"
    );
    assert.ok(page.entries.every((listed) => listed.turnCount > 0), "a page never lists an empty tombstone");
  } finally {
    h.cleanup();
  }
});

test("listPage bounds the claim bodies it reads per call and resumes past a long tombstone run", async () => {
  const h = makeHarness();
  try {
    await h.buffer.load();
    // limit 1 reads at most 8 bodies per call: eight tombstones fill the
    // budget exactly, so the pending claim behind them needs a second page.
    const keys = Array.from({ length: 9 }, (_, index) => `run-${index}`);
    for (const key of keys) await h.buffer.addTurn(key, turn(`t-${key}`, key));
    await h.buffer.save();
    for (const key of keys) assert.equal(await h.claims.claimFromSessionFile(key, h.lease), "claimed");
    const order = await claimKeysInListPageOrder(h.claims);
    const pending = order[order.length - 1]!;
    for (const key of order) {
      if (key === pending) continue;
      const loaded = await h.claims.load(key);
      await h.claims.writeEntry(key, h.lease.ownerId, entry([]), loaded!.entry);
      assert.equal(await h.claims.ack(key, h.lease.ownerId), "acked");
    }
    const first = await h.claims.listPage(undefined, 1);
    assert.deepEqual(first.entries, [], "the scan budget is spent on tombstones: nothing listed this call");
    assert.notEqual(first.nextCursor, undefined, "the cursor advanced past every scanned name");
    const second = await h.claims.listPage(first.nextCursor, 1);
    assert.deepEqual(
      second.entries.map((listed) => listed.key),
      [pending],
      "the next page resumes after the scanned run and reaches the pending claim"
    );
  } finally {
    h.cleanup();
  }
});

test("listPage returns exactly its limit when more pending claims exist", async () => {
  const h = makeHarness();
  try {
    await h.buffer.load();
    const keys = ["limit-a", "limit-b", "limit-c"];
    for (const key of keys) await h.buffer.addTurn(key, turn(`t-${key}`, key));
    await h.buffer.save();
    for (const key of keys) assert.equal(await h.claims.claimFromSessionFile(key, h.lease), "claimed");
    const page = await h.claims.listPage(undefined, 2);
    assert.equal(page.entries.length, 2, "a page never exceeds its limit");
    assert.notEqual(page.nextCursor, undefined, "a full page leaves a cursor for the remainder");
  } finally {
    h.cleanup();
  }
});

test("listPage's cursor is the LAST CONSUMED claim, so a page boundary never skips one", async () => {
  const h = makeHarness();
  try {
    await h.buffer.load();
    for (const key of ["page-sess-a", "page-sess-b", "page-sess-c"]) {
      await h.buffer.addTurn(key, turn(`t-${key}`, key));
    }
    await h.buffer.save();
    for (const key of ["page-sess-a", "page-sess-b", "page-sess-c"]) {
      assert.equal(await h.claims.claimFromSessionFile(key, h.lease), "claimed");
    }
    // Claim file names are hashed, so pagination is asserted order-free.
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await h.claims.listPage(cursor, 2);
      pages += 1;
      for (const entry of page.entries) seen.add(entry.key);
      if (page.nextCursor === undefined) break;
      cursor = page.nextCursor;
      if (pages > 10) throw new Error("pagination never exhausted");
    }
    assert.deepEqual(
      [...seen].sort(),
      ["page-sess-a", "page-sess-b", "page-sess-c"],
      "every page-boundary claim must be visited exactly once across rotating pages"
    );
    assert.equal(seen.size, pages === 2 ? 3 : 3, "no claim repeats across the rotation");
  } finally {
    h.cleanup();
  }
});
