import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseConfig } from "../config.js";
import { SmartBuffer } from "../buffer.js";
import type { BufferStorage } from "../buffer-persistence.js";
import type { CorrectionService } from "../correction/correction-service.js";
import type { StorageManager } from "../index.js";
import { SessionObserverState } from "../session-observer-state.js";
import { TranscriptManager } from "../transcript.js";
import type { BufferState, BufferTurn } from "../types.js";
import { ExtractionQueueCoordinator } from "./extraction-queue-coordinator.js";
import { queueBufferedCaptureScopeGroups } from "./extraction-task-queueing.js";
import { chainPrefixEquivalent, createTurnRepresentationIndex, ExtractionSnapshotSharingRegistry, materializeChain, turnRepresentationEquivalent, type SnapshotChain } from "./extraction-queue-snapshot-sharing.js";
import { bufferTurnsEqual } from "../buffer-turn-helpers.js";
import {
  TurnIngestionCoordinator,
  type TurnIngestionDeps,
} from "./turn-ingestion.js";

/**
 * Controlled real-queue workload for the unbounded-retention flaw (#3324
 * follow-up). While the drain is blocked (the production OOM shape: LLM
 * latency >> trigger cadence), every new buffered turn re-triggers
 * extraction and enqueues a FULL prefix snapshot of the buffer. On current
 * main each queued closure retains its own deep copy of every overlapping
 * turn, so queued memory grows superlinearly with trigger count. The bounded
 * design shares turn objects across overlapping queued snapshots of the same
 * buffer key — exact value semantics (bufferTurnsEqual) with O(union)
 * retention instead of O(sum of snapshots).
 */

class FakeStorage implements BufferStorage {
  constructor(private readonly initial: BufferState) {}
  async loadBuffer(): Promise<BufferState> {
    return structuredClone(this.initial);
  }
  async saveBuffer(): Promise<void> {}
}

interface Harness {
  coordinator: TurnIngestionCoordinator;
  queue: ExtractionQueueCoordinator;
  buffer: SmartBuffer;
  /** Turn arrays as they reached the extraction boundary, in drain order. */
  received: BufferTurn[][];
  /** Release the blocked drain; resolves when every accepted task exited. */
  release(): Promise<void>;
  /** Accepted tasks: running or queued. */
  outstanding(): number;
}

function makeTurn(content: string): BufferTurn {
  return {
    role: "user",
    content,
    timestamp: "2026-08-17T00:00:00.000Z",
    sessionKey: "k",
  };
}

interface BufferOverrides {
  namespacesEnabled?: boolean;
  namespacePolicies?: unknown[];
}

function makeHarness(
  bufferMaxTurns = 1,
  configOverrides: BufferOverrides = {},
  runExtractionHook?: (turns: readonly BufferTurn[]) => void,
  opts: {
    queueDepth?: number;
    shouldQueueExtraction?: TurnIngestionDeps["shouldQueueExtraction"];
  } = {},
): Harness {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-queue-retention-"));
  const storage = new FakeStorage({ turns: [], lastExtractionAt: null, extractionCount: 0 });
  const buffer = new SmartBuffer(
    parseConfig({ triggerMode: "every_n", bufferMaxTurns, bufferSaveDebounceMs: 0, memoryDir }),
    storage,
  );
  const queue = new ExtractionQueueCoordinator(1, opts.queueDepth);
  const received: BufferTurn[][] = [];
  const { promise: gate, resolve: openGate } = Promise.withResolvers<void>();
  let coordinatorRef: TurnIngestionCoordinator | undefined;
  const config = parseConfig({
    triggerMode: "every_n",
    bufferMaxTurns,
    bufferSaveDebounceMs: 0,
    memoryDir,
    ...configOverrides,
  });
  const deps: TurnIngestionDeps = {
    buffer,
    config,
    getStorage: async (): Promise<StorageManager> => {
      throw new Error("unexpected getStorage");
    },
    bulkImportWriteNamespace: () => "default",
    extractionQueueCoordinator: queue,
    heartbeatObserverChains: new Map<string, Promise<void>>(),
    lcmEngine: null,
    passiveCorrectionDedup: new Set<string>(),
    passiveCorrectionService: (): CorrectionService => {
      throw new Error("unexpected passiveCorrectionService");
    },
    passiveCorrectionTelemetry: {
      detected: 0,
      queued: 0,
      autoApplied: 0,
      suppressedReasonCounts: {},
    },
    queueBufferedExtraction: (
      ...args: Parameters<TurnIngestionDeps["queueBufferedExtraction"]>
    ): Promise<void> => {
      const coordinator = coordinatorRef;
      assert.ok(coordinator, "coordinator must be constructed before queueing");
      return coordinator.queueBufferedExtraction(...args);
    },
    resolveMemoryIdOrHandle: () => {
      throw new Error("unexpected resolveMemoryIdOrHandle");
    },
    runExtraction: async (turns: BufferTurn[]) => {
      received.push(turns);
      runExtractionHook?.(turns);
      await gate;
      return {
        status: "completed" as const,
        persistedCount: 0,
        durableOutputCount: 0,
      };
    },
    sessionObserver: new SessionObserverState({ memoryDir, debounceMs: 0, bands: [] }),
    shouldQueueExtraction: opts.shouldQueueExtraction ?? (() => true),
    transcript: new TranscriptManager(config),
  };
  const coordinator = new TurnIngestionCoordinator(deps);
  coordinatorRef = coordinator;
  return {
    coordinator,
    queue,
    buffer,
    received,
    release: async () => {
      openGate();
      await queue.waitForIdle(30_000);
    },
    outstanding: () => queue.length + (queue.isProcessing ? 1 : 0),
  };
}

test("overlapping same-scope triggers coalesce into one pending task (#3701)", async () => {
  // The production shape of #3701: one worker held busy while fresh turns
  // each enqueue a full prefix slice of the same buffer. Coalescing folds
  // every later slice into the ONE unstarted pending task — the queue holds
  // at most a running task plus one pending task per scope, and the pending
  // window becomes the union of every folded slice (turns moved, not dropped).
  const h = makeHarness();
  const turns = 40;
  for (let index = 1; index <= turns; index += 1) {
    await h.coordinator.processTurn("user", `turn ${index} ${"x".repeat(64)}`, "k");
  }
  assert.equal(h.outstanding(), 2, "drain blocked: one running task + one coalesced pending task");
  await h.release();

  assert.equal(h.received.length, 2, "two tasks start: the first window, then the folded union");
  assert.equal(h.received[0]?.length, 1, "the running task keeps its own first-turn window");
  assert.equal(h.received[1]?.length, turns, "the coalesced window covers every folded trigger");
  // Bounded-memory proof: the folded window aliases the running task's turn
  // objects — the queue retains the union of turn objects, never copies.
  const first = h.received[0];
  const union = h.received[1];
  assert.ok(first && union, "both windows present in drain order");
  for (let offset = 0; offset < first.length; offset += 1) {
    assert.ok(first[offset] === union[offset], `window 2 aliases window 1's turn at offset ${offset}`);
  }
});

test("FIFO windows and value equality hold across coalescing", async () => {
  const h = makeHarness();
  const turns = 12;
  for (let index = 1; index <= turns; index += 1) {
    await h.coordinator.processTurn("user", `content ${index}`, "k");
  }
  await h.release();

  assert.equal(h.received.length, 2, "the first window runs, the rest fold into one union pass");
  assert.equal(h.received[0]?.length, 1);
  assert.equal(h.received[0]?.[0]?.content, "content 1");
  const union = h.received[1];
  assert.ok(union, "folded union window present");
  assert.equal(union.length, turns, "every triggered turn extracted exactly once");
  for (let offset = 0; offset < turns; offset += 1) {
    assert.equal(union[offset]?.content, `content ${offset + 1}`, "union keeps buffer order");
  }
  assert.equal(h.queue.isProcessing, false);
});

test("a folded caller's settlement forwards to the pending task's (#3701)", async () => {
  const h = makeHarness();
  // Occupies the single worker; later enqueues stay queued behind it.
  await h.coordinator.processTurn("user", "running", "k");
  const settled: string[] = [];
  await h.coordinator.queueBufferedExtraction([makeTurn("leader window")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  await h.coordinator.queueBufferedExtraction([makeTurn("folded turn")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
    onTaskSettled: (error, result) => settled.push(error === undefined ? `ok:${result?.status}` : "err"),
  });
  assert.equal(h.queue.length, 1, "the second same-scope enqueue folds instead of queueing");
  await h.release();
  assert.equal(h.received.length, 2, "running window + one folded-union task");
  assert.deepEqual(h.received[1]?.map((turn) => turn.content), ["leader window", "folded turn"]);
  assert.deepEqual(settled, ["ok:completed"], "folded caller resolves with the task's own result");
});

test("a scope-pinned window never folds into a differently-scoped pending task (#3701)", async () => {
  const h = makeHarness();
  await h.coordinator.processTurn("user", "running", "k");
  await h.coordinator.queueBufferedExtraction([makeTurn("plain window")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  const pinned = { ...makeTurn("pinned turn"), writeNamespaceOverride: "ns-x" };
  await h.coordinator.queueBufferedExtraction([pinned], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  assert.equal(h.queue.length, 2, "different per-turn scope class → separate pending tasks");
  await h.release();
  assert.equal(h.received.length, 3, "each scope drains as its own task");
});

test("a folded caller's abort settles early; the pending task keeps its turns (#3701)", async () => {
  const h = makeHarness();
  await h.coordinator.processTurn("user", "running", "k");
  await h.coordinator.queueBufferedExtraction([makeTurn("leader window")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  const controller = new AbortController();
  const settled: unknown[] = [];
  await h.coordinator.queueBufferedExtraction([makeTurn("fold then abort")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
    abortSignal: controller.signal,
    onTaskSettled: (error) => settled.push(error),
  });
  assert.equal(h.queue.length, 1);
  controller.abort();
  assert.equal(settled.length, 1, "the folded caller settles on its own abort signal");
  await h.release();
  assert.equal(h.received.length, 2, "the pending task still runs — folded turns were moved, not dropped");
  assert.deepEqual(h.received[1]?.map((turn) => turn.content), ["leader window", "fold then abort"]);
});

test("a leader's abort never settles folded callers; the entry still extracts (#3701)", async () => {
  const h = makeHarness();
  await h.coordinator.processTurn("user", "running", "k");
  const controller = new AbortController();
  await h.coordinator.queueBufferedExtraction([makeTurn("leader")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
    abortSignal: controller.signal,
  });
  const settled: string[] = [];
  await h.coordinator.queueBufferedExtraction([makeTurn("folded")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
    onTaskSettled: (error, result) => settled.push(error === undefined ? `ok:${result?.status}` : "err"),
  });
  assert.equal(h.queue.length, 1, "one pending entry: the leader's");
  controller.abort();
  assert.deepEqual(settled, [], "the leader's abort must not settle folded callers");
  await h.release();
  assert.deepEqual(h.received.map((window) => window.map((turn) => turn.content)), [
    ["running"],
    ["leader", "folded"],
  ], "the leader's stale entry still extracts the union for the folded callers");
  assert.deepEqual(settled, ["ok:completed"], "folded caller settles with the run's result");
});

test("a folded caller's onDurableCommit fires once, with the completed union (#3701)", async () => {
  const h = makeHarness();
  await h.coordinator.processTurn("user", "running", "k");
  await h.coordinator.queueBufferedExtraction([makeTurn("leader")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  let commits = 0;
  await h.coordinator.queueBufferedExtraction([makeTurn("folded")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
    onDurableCommit: () => {
      commits += 1;
    },
  });
  await h.release();
  assert.equal(commits, 1, "the folded caller's commit fires once with the completed window");
});

test("a settled task never deletes a successor's coalesce registration (#3701)", async () => {
  const h = makeHarness();
  // A occupies the worker and blocks on the drain gate. Its onTaskSettled
  // fires AFTER A's slot delete but BEFORE the worker starts B — the exact
  // window where an unguarded delete would drop B's registration. Enqueue D
  // inside that window: it must still fold into B's pending record.
  await h.coordinator.queueBufferedExtraction([makeTurn("a")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
    onTaskSettled: () => {
      void h.coordinator.queueBufferedExtraction([makeTurn("d")], "trigger_mode", {
        bufferKey: "k",
        preemptable: true,
      });
    },
  });
  while (h.received.length === 0) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await h.coordinator.queueBufferedExtraction([makeTurn("b")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  assert.equal(h.queue.length, 1, "B is the one pending task while A runs");
  await h.release();
  assert.equal(h.received.length, 2, "D folded into B — A's settle kept B's registration");
  assert.deepEqual(h.received[1]?.map((turn) => turn.content), ["b", "d"]);
});

test("an aborted task's stale entry never deletes a successor's registration (#3701)", async () => {
  // Queue order: [A-stale, X, B]. A aborted while queued, so its entry is
  // stale — its task-start delete must not remove B's fresh registration.
  // X sits between them with a different scope class; inside X's run a
  // same-scope enqueue D must still fold into B (B's record present), not
  // register a third task.
  let dSent = false;
  const h = makeHarness(1, {}, (turns) => {
    if (!dSent && turns.some((turn) => turn.content === "x")) {
      dSent = true;
      void h.coordinator.queueBufferedExtraction([makeTurn("d")], "trigger_mode", {
        bufferKey: "k",
        preemptable: true,
      });
    }
  });
  await h.coordinator.processTurn("user", "running", "k");
  const controller = new AbortController();
  await h.coordinator.queueBufferedExtraction([makeTurn("a")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
    abortSignal: controller.signal,
  });
  const xTurn = { ...makeTurn("x"), writeNamespaceOverride: "ns-x" };
  await h.coordinator.queueBufferedExtraction([xTurn], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  controller.abort();
  await h.coordinator.queueBufferedExtraction([makeTurn("b")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  await h.release();
  assert.equal(h.received.length, 3, "D folded into B — the stale entry kept B's registration");
  assert.deepEqual(h.received[2]?.map((turn) => turn.content), ["b", "d"]);
});

test("distinct scopes stay independent: different accepted pins never alias", async () => {
  const h = makeHarness(
    10_000,
    {
      namespacesEnabled: true,
      namespacePolicies: [
        { name: "ns-a", readPrincipals: ["*"], writePrincipals: ["principal-a"] },
        { name: "ns-b", readPrincipals: ["*"], writePrincipals: ["principal-b"] },
      ],
    },
  );
  const base = makeTurn("ordinary");
  const acceptedA: BufferTurn = {
    ...makeTurn("accepted A"),
    acceptedCapture: true,
    writeNamespaceOverride: "ns-a",
    principalOverride: "principal-a",
  };
  const acceptedB: BufferTurn = {
    ...makeTurn("accepted B"),
    acceptedCapture: true,
    writeNamespaceOverride: "ns-b",
    principalOverride: "principal-b",
  };
  const seeded = [base, acceptedA, acceptedB, { ...acceptedA, content: "accepted A2" }];
  for (const turn of seeded) await h.buffer.addTurn("k", turn);
  const settlementPromises: Promise<void>[] = [];
  queueBufferedCaptureScopeGroups(
    h.coordinator.queueBufferedExtraction.bind(h.coordinator),
    seeded,
    "k",
    { onExtractionQueued: (promise) => settlementPromises.push(promise) },
  );
  await h.release();
  await Promise.allSettled(settlementPromises);
  // Each scope group is its own queued task with its own window; no cross-scope
  // turn objects may be shared.
  const acceptedAWindow = h.received.find(
    (window) => window.some((turn) => turn.writeNamespaceOverride === "ns-a"),
  );
  const acceptedBWindow = h.received.find(
    (window) => window.some((turn) => turn.writeNamespaceOverride === "ns-b"),
  );
  assert.ok(acceptedAWindow && acceptedBWindow, "both scope groups drain");
  for (const a of acceptedAWindow) {
    for (const b of acceptedBWindow) {
      assert.ok(a !== b, "cross-scope turn objects must never alias");
    }
  }
  assert.ok(settlementPromises.length >= 1);
});

test("front preemption still works: front task runs first, queued work intact", async () => {
  const h = makeHarness();
  await h.coordinator.processTurn("user", "queued 1", "k");
  await h.coordinator.processTurn("user", "queued 2", "k");
  assert.equal(h.outstanding(), 2);
  const order: string[] = [];
  h.queue.enqueue(
    async () => {
      order.push("front");
    },
    { front: true, key: "k" },
  );
  await h.release();
  assert.deepEqual(order, ["front"]);
  assert.equal(h.received.length, 2, "queued extraction work survives a front task");
  assert.equal(h.received[0]?.[0]?.content, "queued 1", "per-key FIFO order preserved");
});

test("pre-aborted automatic capture settles without queueing", async () => {
  const h = makeHarness();
  const controller = new AbortController();
  controller.abort();
  const turns = [makeTurn("never extracted")];
  await h.coordinator.queueBufferedExtraction(turns, "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
    abortSignal: controller.signal,
  });
  await h.release();
  assert.equal(h.received.length, 0, "aborted before start: extraction never runs");
  assert.equal(h.queue.length, 0);
});

test("abort while queued: settled task starts, skips extraction, queue drains", async () => {
  const h = makeHarness();
  const controller = new AbortController();
  // Occupies the single worker (starts synchronously on enqueue).
  await h.coordinator.processTurn("user", "running", "k");
  // Same key: queues behind the running task while the drain is blocked.
  const settled: unknown[] = [];
  await h.coordinator.queueBufferedExtraction([makeTurn("queued then aborted")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
    abortSignal: controller.signal,
    onTaskSettled: (error) => settled.push(error),
  });
  assert.equal(h.outstanding(), 2);
  controller.abort();
  await h.release();
  assert.equal(h.queue.length, 0);
  assert.equal(h.queue.isProcessing, false);
  assert.equal(h.received.length, 1, "running window finishes; queued window never extracts");
  assert.equal(h.received[0]?.[0]?.content, "running");
  assert.equal(settled.length, 1, "queued task settles exactly once from the abort");
});

test("abort while queued: onTaskExit fires at once, not after the queue head finishes", async () => {
  const h = makeHarness();
  const controller = new AbortController();
  // Occupies the single worker; the drain stays blocked until release().
  await h.coordinator.processTurn("user", "running", "k");
  let exited = 0;
  await h.coordinator.queueBufferedExtraction([makeTurn("queued then aborted")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
    abortSignal: controller.signal,
    onTaskExit: () => { exited += 1; },
  });
  controller.abort();
  // A claim-lease owner waiting on this exit must not be held by an unrelated
  // running extraction: nothing of this task ever ran.
  assert.equal(exited, 1, "queued task that never started reports exit on abort");
  await h.release();
  assert.equal(exited, 1, "the later no-op closure run does not report a second exit");
});

test("sharing bound: coalesced work leaves one node per task, registry drains to zero", async () => {
  // Under #3701 coalescing only the first two same-scope snapshots become
  // queued tasks (the running window + the one pending window); later
  // triggers fold into the pending task's extras and never admit a node.
  const h = makeHarness();
  const turns = 30;
  for (let index = 1; index <= turns; index += 1) {
    await h.coordinator.processTurn("user", `bound ${index}`, "k");
  }
  const stats = h.coordinator.snapshotSharing.stats();
  assert.equal(stats.queuedNodes, 2, "one chain node per queued task, not per trigger");
  assert.equal(stats.queuedTailRefs, 2, "distinct reference slots = union of the two windows");
  // Documents what un-shared un-coalesced retention would be for the same
  // workload: the sum over full prefix snapshots (1+2+...+N).
  assert.equal(stats.queuedTotalRefs, 3, "retained refs are the two admitted windows");
  await h.release();
  const drained = h.coordinator.snapshotSharing.stats();
  assert.equal(drained.queuedNodes, 0, "registry empties after the drain");
  assert.equal(drained.queuedTailRefs, 0);
  assert.equal(drained.queuedTotalRefs, 0);
});

test("non-overlapping snapshots start fresh chains and stay exact", async () => {
  const h = makeHarness();
  await h.coordinator.queueBufferedExtraction([makeTurn("first era")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  await h.coordinator.queueBufferedExtraction([makeTurn("second era")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  const stats = h.coordinator.snapshotSharing.stats();
  assert.equal(stats.queuedNodes, 2);
  assert.equal(stats.queuedTailRefs, 2, "no overlap: nothing shared");
  await h.release();
  assert.equal(h.received[0]?.[0]?.content, "first era");
  assert.equal(h.received[1]?.[0]?.content, "second era");
});

test("representation guard: bufferTurnsEqual turns differing in ignored fields never share", async () => {
  const registry = new ExtractionSnapshotSharingRegistry();
  const plain: BufferTurn = makeTurn("identical");
  const withParts: BufferTurn = { ...makeTurn("identical"), parts: [{ kind: "text", payload: { text: "identical" } }] };
  const contextOnly: BufferTurn = { ...makeTurn("identical"), extractionContextOnly: true };
  assert.ok(bufferTurnsEqual(plain, withParts), "precondition: bufferTurnsEqual ignores parts");
  registry.admit("k", [plain]);
  registry.admit("k", [withParts]);
  registry.admit("k", [contextOnly]);
  const stats = registry.stats();
  assert.equal(stats.queuedNodes, 3, "each differing-representation turn starts its own chain");
  assert.equal(stats.queuedTailRefs, 3, "nothing shared across representation-inequivalent turns");
  // The representation check is strictly stronger than bufferTurnsEqual.
  assert.ok(!turnRepresentationEquivalent(plain, withParts));
  assert.ok(!turnRepresentationEquivalent(plain, contextOnly));
});

test("continuous enqueue/dequeue cycles: released ancestors erode, retention returns to zero", async () => {
  // Codex P2 reproduction attempt: under continuous single-key
  // enqueue/dequeue, completed ("released") ancestors stay reachable via
  // `base` while any descendant is queued. Their content is the descendant's
  // own window prefix (verified element-wise at admit), so retention is the
  // union of the still-owed windows — and when every task has exited, the
  // registry must return to exactly zero with no historical remainder.
  const registry = new ExtractionSnapshotSharingRegistry();
  const cycles = 500;
  const live: { node: SnapshotChain }[] = [];
  let peakQueuedTotalRefs = 0;
  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    const turns: BufferTurn[] = [];
    for (let offset = 1; offset <= cycle; offset += 1) turns.push(makeTurn(`cycle ${offset}`));
    live.push({ node: registry.admit("k", turns) });
    // Interleaved drain: the oldest live task exits before the next admit,
    // exactly the continuous enqueue/dequeue shape.
    if (live.length > 2) {
      const oldest = live.shift();
      assert.ok(oldest, "oldest live entry present");
      registry.release(oldest.node);
    }
    const stats = registry.stats();
    if (stats.queuedTotalRefs > peakQueuedTotalRefs) peakQueuedTotalRefs = stats.queuedTotalRefs;
  }
  // Drain everything.
  for (const entry of live) registry.release(entry.node);
  const final = registry.stats();
  assert.equal(final.queuedNodes, 0, "no historical nodes survive full drain");
  assert.equal(final.queuedTailRefs, 0, "no historical reference slots survive");
  assert.equal(final.queuedTotalRefs, 0, "no historical total survives");
  assert.ok(peakQueuedTotalRefs > 0, "peak was observed");
});

test("single unchanged turn, one outstanding: reachable chain depth stays bounded", async () => {
  // Exact Codex P2 shape: 10,000 cycles of one-unchanged-turn admissions
  // with exactly one outstanding node (admit, then release the previous).
  // Every admission against an equivalent base creates a tail=[] node
  // chained onto the previous one: reachable depth grew to 10,000 while
  // stats reported nodes=1 / tailRefs=0.
  const registry = new ExtractionSnapshotSharingRegistry();
  const cycles = 10_000;
  const turn: BufferTurn = makeTurn("unchanged");
  let previous: SnapshotChain | undefined;
  let maxReachableDepth = 0;
  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    const node = registry.admit("k", [turn]);
    if (previous) registry.release(previous);
    previous = node;
    let depth = 0;
    for (let walk: SnapshotChain | undefined = node; walk; walk = walk.base) depth += 1;
    if (depth > maxReachableDepth) maxReachableDepth = depth;
  }
  assert.equal(maxReachableDepth, 1, "identical windows reuse the same chain node: depth stays 1");
  const stats = registry.stats();
  // The final release may or may not remove the shared node depending on
  // which sharer exited last; either way at most one bounded node remains.
  assert.ok(stats.queuedNodes <= 1, "at most one bounded node remains");
  assert.ok(stats.queuedTailRefs <= 1, "truthful distinct reference count");
  assert.ok(stats.queuedTotalRefs <= 1, "truthful total");
  assert.ok(stats.queuedReachableDepth <= 1, "truthful reachable depth");
});

test("overlapping identical tasks keep the shared node until the last holder releases", async () => {
  // Main follow-up to the Codex P2 fix: node reuse must keep registry
  // accounting truthful while ANY sharer is still outstanding — the first
  // completion may not drop the only bucket entry, and later identical
  // admissions must keep aliasing onto the shared node.
  const registry = new ExtractionSnapshotSharingRegistry();
  const turn: BufferTurn = makeTurn("shared window");
  const a = registry.admit("k", [turn]);
  const b = registry.admit("k", [turn]);
  const c = registry.admit("k", [turn]);
  assert.ok(a === b && b === c, "three overlapping identical tasks share one node");
  assert.equal(registry.stats().queuedNodes, 1);
  registry.release(a);
  // RED on current code: the first release must not empty the registry while
  // b and c still hold the node.
  let stats = registry.stats();
  assert.equal(stats.queuedNodes, 1, "shared node survives until the last holder releases");
  assert.equal(stats.queuedTailRefs, 1, "content still counted while sharers remain");
  assert.equal(stats.queuedHolders, 2, "per-task holder count tracks outstanding sharers");
  assert.equal(stats.unsharedEquivalentRefs, 2, "unshared equivalent: 2 tasks x 1-turn chain");
  assert.equal(stats.queuedReachableDepth, 1);
  const d = registry.admit("k", [turn]);
  assert.equal(d, b, "later identical admission keeps aliasing onto the shared node");
  registry.release(b);
  stats = registry.stats();
  assert.equal(stats.queuedNodes, 1, "c and d still hold the shared node");
  registry.release(c);
  registry.release(d);
  stats = registry.stats();
  assert.equal(stats.queuedNodes, 0, "registry empties when the last holder releases");
  assert.equal(stats.queuedTailRefs, 0);
  assert.equal(stats.queuedTotalRefs, 0);
  assert.equal(stats.queuedHolders, 0);
  assert.equal(stats.unsharedEquivalentRefs, 0);
  assert.equal(stats.queuedReachableDepth, 0);
});

test("turn representation index dedupes by consumer equivalence (#3701)", () => {
  const base = makeTurn("same");
  const index = createTurnRepresentationIndex([base]);
  assert.equal(index.addIfAbsent(base), false, "same reference is already covered");
  assert.equal(index.addIfAbsent({ ...base }), false, "equivalent copy is already covered");
  assert.equal(
    index.addIfAbsent({ ...base, extractionContextOnly: true }),
    true,
    "context-only twin is a distinct equivalence class",
  );
  // Bucket-collision path: two different `parts` arrays share the serializable
  // bucket key yet stay distinct under the strict comparator.
  assert.equal(index.addIfAbsent({ ...base, parts: [] }), true);
  assert.equal(index.addIfAbsent({ ...base, parts: [] }), true, "a second parts ref is still its own class");
  assert.equal(index.addIfAbsent(makeTurn("different")), true);
});

test("refusal path releases exactly once: registry stays balanced for later work", async () => {
  const h = makeHarness();
  h.queue.stopAccepting();
  await h.coordinator.queueBufferedExtraction([makeTurn("refused")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  // The refusal branch releases the node before any closure existed; the
  // accounting must be back to zero with no phantom holder, or the next
  // admission cycle would drift.
  assert.deepEqual(h.coordinator.snapshotSharing.stats(), {
    queuedNodes: 0,
    queuedTotalRefs: 0,
    queuedTailRefs: 0,
    queuedReachableDepth: 0,
    queuedHolders: 0,
    unsharedEquivalentRefs: 0,
  });
  h.queue.resumeAccepting();
  await h.coordinator.queueBufferedExtraction([makeTurn("after refusal")], "trigger_mode", {
    bufferKey: "k",
    preemptable: true,
  });
  const stats = h.coordinator.snapshotSharing.stats();
  assert.equal(stats.queuedNodes, 1, "post-refusal admission registers normally");
  assert.equal(stats.queuedHolders, 1);
  await h.release();
  assert.equal(h.coordinator.snapshotSharing.stats().queuedHolders, 0);
});

test("stats report per-task holders and unshared equivalent separately from nodes", async () => {
  const registry = new ExtractionSnapshotSharingRegistry();
  const turns: BufferTurn[] = [makeTurn("a"), makeTurn("b")];
  registry.admit("k", turns);
  registry.admit("k", turns);
  registry.admit("k", turns);
  const stats = registry.stats();
  assert.equal(stats.queuedNodes, 1, "one distinct chain");
  assert.equal(stats.queuedHolders, 3, "three outstanding tasks");
  assert.equal(stats.queuedTotalRefs, 2, "chain content slots");
  assert.equal(stats.unsharedEquivalentRefs, 6, "3 tasks x 2-turn chain without sharing");
});

test("released ancestors reachable via base are counted exactly once", async () => {
  // Main stats-defect shape: admit [a], admit [a,b], release the first node.
  // The first node is out of the bucket but still reachable through the
  // second node's base, so both turn references are retained while only one
  // direct tail remains — bucket-node sums under-reported this (tailRefs=1).
  const registry = new ExtractionSnapshotSharingRegistry();
  const a = registry.admit("k", [makeTurn("a")]);
  const b = registry.admit("k", [makeTurn("a"), makeTurn("b")]);
  registry.release(a);
  const stats = registry.stats();
  assert.equal(stats.queuedNodes, 1, "one registered node");
  assert.equal(stats.queuedTailRefs, 2, "both reachable turn references counted");
  assert.equal(stats.queuedReachableDepth, 2, "released ancestor still reachable via base");
  assert.equal(stats.queuedHolders, 1, "one outstanding task");
  assert.equal(stats.unsharedEquivalentRefs, 2, "1 task x 2-turn window");
  assert.equal(stats.queuedTotalRefs, 2, "per-node window basis");
  // Sibling nodes sharing a base chain: shared ancestors count once in the
  // reachable tail set but once per node in the per-task window basis.
  const c = registry.admit("k", [makeTurn("a"), makeTurn("b"), makeTurn("c")]);
  assert.equal(c.base, b, "chains onto the queued sibling");
  const siblingStats = registry.stats();
  assert.equal(siblingStats.queuedTailRefs, 3, "shared ancestors counted once");
  assert.equal(siblingStats.unsharedEquivalentRefs, 5, "2 + 3 per-task windows");
  registry.release(b);
  registry.release(c);
  assert.equal(registry.stats().queuedTailRefs, 0, "all reachable slots released with the chain");
});

test("10,000-deep queued chain materializes without stack overflow", async () => {
  const registry = new ExtractionSnapshotSharingRegistry();
  const depth = 10_000;
  let last: ReturnType<ExtractionSnapshotSharingRegistry["admit"]> | undefined;
  // One shared array grown in place mirrors the real pump: every trigger
  // hands out a full prefix snapshot of the same buffer.
  const turns: BufferTurn[] = [];
  for (let index = 1; index <= depth; index += 1) {
    turns.push(makeTurn(`deep ${index}`));
    last = registry.admit("k", turns);
  }
  const stats = registry.stats();
  assert.equal(stats.queuedNodes, depth, "one node per trigger");
  assert.equal(stats.queuedTailRefs, depth, "shared suffix refs equal the union");
  assert.ok(last, "deepest node recorded");
  const materialized = materializeChain(last);
  assert.equal(materialized.length, depth);
  assert.equal(materialized[0]?.content, "deep 1");
  assert.equal(materialized[depth - 1]?.content, `deep ${depth}`);
  turns.push(makeTurn(`deep ${depth + 1}`));
  assert.ok(last && chainPrefixEquivalent(last, turns), "prefix equivalence at depth");
});

test("a queue-depth refusal leaves no dedupe fingerprint behind (#3799)", async () => {
  // shouldQueueExtraction peeks with commit:false; the fingerprint commits
  // only after the queue accepts the task. A full queue refusing the
  // enqueue must not record it — otherwise a heartbeat replaying the same
  // turns dedupe-skips the very work the queue just shed.
  const committed = new Set<string>();
  const fingerprint = (turns: readonly BufferTurn[]) =>
    turns.map((turn) => turn.content).join("|");
  const shouldQueueExtraction: TurnIngestionDeps["shouldQueueExtraction"] = (
    turns,
    options = {},
  ) => {
    const key = fingerprint(turns);
    if (committed.has(key)) return false;
    if (options.commit !== false) committed.add(key);
    return true;
  };
  const h = makeHarness(1, {}, undefined, { queueDepth: 1, shouldQueueExtraction });

  // Distinct sessions: no same-scope folding — each trigger enqueues for real.
  await h.coordinator.processTurn("user", "first", "sess-a"); // runs, blocked on the gate
  await h.coordinator.processTurn("user", "second", "sess-b"); // queued at cap
  assert.equal(h.queue.length, 1);

  await h.coordinator.processTurn("user", "third", "sess-c"); // refused at the cap
  const refusedTurns = [makeTurn("third")];
  refusedTurns.forEach((turn) => (turn.sessionKey = "sess-c"));
  assert.equal(
    shouldQueueExtraction(refusedTurns, { bufferKey: "sess-c" }),
    true,
    "the refused task's fingerprint must not be committed",
  );

  await h.release();
  // Once capacity returns, the same turns re-qualify and enqueue.
  await h.coordinator.processTurn("user", "fourth", "sess-c");
  assert.ok(
    h.received.some((turns) => turns.some((turn) => turn.sessionKey === "sess-c")),
    "session c's turns extract after the drain",
  );
});
