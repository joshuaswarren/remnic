// Daemon-owned backlog scheduler: ONE bounded in-process loop that claims and
// drains ALL persisted extraction backlog — startup (existing claims + buffered
// sessions), new persisted work (ticks), retry-while-pending (backoff, no busy
// loops) — with bounded memory (counts only, never payload lists) and the
// queue's own concurrency as the in-flight bound.
//
// Claim authority: an existing claim (including an EMPTY ack tombstone) is
// authoritative over the live buffer's in-memory copy; a tombstoned key is
// never re-claimed or counted as work, and new ingress consumes the tombstone
// through the native save path before the key becomes a candidate again.
import assert from "node:assert/strict";
import test from "node:test";

import { hostname } from "node:os";
import { log } from "./logger.js";
import {
  BacklogScheduler,
  type BacklogSchedulerDeps,
  type BacklogSchedulerOptions,
  wireBacklogScheduler,
} from "./orchestration/backlog-scheduler.js";
import type { DrainSessionOutcome } from "./orchestration/buffer-drain-runner.js";
import { ExtractionQueueCoordinator } from "./orchestration/extraction-queue-coordinator.js";
import { Orchestrator } from "./orchestrator.js";
import {
  cleanupDir,
  makeHarmonicLifecycleConfig,
  memoryFilesContaining,
  mkTempMemoryDir,
  singleFactResult,
  stubExtraction,
} from "./testing/orchestrator-lite.js";
import type { DrainLease } from "./storage/buffer-drain-claims.js";
import type { BufferTurn } from "./types.js";
import { bufferTurnDigest, type DrainTombstone } from "./buffer-turn-helpers.js";

/** Drain tombstones are identity-digest markers, one per extracted occurrence. */
function markers(turns: BufferTurn[]): DrainTombstone[] {
  return turns.map((turn) => ({ g: bufferTurnDigest(turn), n: 1 }));
}

interface StubState {
  /** Live pending counts per key, as the scheduler's bounded scan sees them. */
  counts: Map<string, { turns: number; retainedTurns: number }>;
  /** Keys the claim store already holds (including empty tombstones). */
  claimed: Set<string>;
  /** Pending turns per existing claim (0 = drained tombstone). */
  claimTurns: Map<string, number>;
  /** Keys the scheduler claimed via the native rename path. */
  claimedThisRun: Set<string>;
  /** Drain outcomes to hand back, in submission order. */
  outcomes: DrainSessionOutcome[];
  /** Settled drain submissions (key, outcome). */
  drained: { key: string; outcome: DrainSessionOutcome }[];
}

function makeDeps(state: StubState, queue: ExtractionQueueCoordinator): BacklogSchedulerDeps {
  return {
    queue,
    claims: {
      list: async () =>
        [...state.claimed].map((key) => ({
          key,
          turnCount: state.claimTurns.get(key) ?? 0,
          leased: false,
          leaseExpired: true,
        })),
      claimFromSessionFile: async (key) => {
        if (state.claimed.has(key) || state.claimedThisRun.has(key)) return "already_claimed";
        const turns = state.counts.get(key)?.turns ?? 0;
        if (turns === 0) return "empty";
        state.claimedThisRun.add(key);
        // The renamed claim holds the session's pending turns.
        state.claimed.add(key);
        state.claimTurns.set(key, turns);
        return "claimed";
      },
      isClaimed: (key) => state.claimed.has(key) || state.claimedThisRun.has(key),
      listPage: async (after, limit) => {
        // Contract: listPage returns claims with pending turns only.
        const names = [...state.claimed].filter((key) => (state.claimTurns.get(key) ?? 0) > 0).sort();
        const start = after === undefined ? 0 : names.findIndex((n) => n > after);
        const begin = start < 0 ? names.length : start;
        const out = names
          .slice(begin, begin + limit)
          .map((key) => ({ key, turnCount: state.claimTurns.get(key) ?? 0, leased: false, leaseExpired: true }));
        // Like the store: the cursor is the last name returned, so no claim is skipped at a page boundary.
        return { entries: out, nextCursor: out.at(-1)?.key };
      },
    },
    liveBufferCounts: () => state.counts,
    lease: (ownerId) => ({
      ownerId,
      pid: process.pid,
      host: hostname(),
      acquiredAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      leaseMs: 60_000,
    }),
    drainKey: async (key) => {
      const outcome = state.outcomes.shift() ?? emptyOutcome(key);
      state.drained.push({ key, outcome });
      // A drained claim is an empty tombstone: authoritative, no pending turns.
      if (outcome.status === "drained") state.claimTurns.set(key, 0);
      return outcome;
    },
  };
}

function emptyOutcome(key: string, overrides: Partial<DrainSessionOutcome> = {}): DrainSessionOutcome {
  return {
    key,
    status: "drained",
    turnsAtStart: 0,
    turnsRemaining: 0,
    persistedCount: 0,
    durableOutputCount: 0,
    ...overrides,
  };
}

function turn(content: string, sessionKey: string, timestamp = "2026-11-01T00:00:00.000Z"): BufferTurn {
  return { role: "user", content, timestamp, sessionKey };
}

test("scheduler instances use distinct lease tokens through claim and drain", async () => {
  const issuedOwners: string[] = [];
  const drainedOwners: string[] = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const key = `token-session-${attempt}`;
    const queue = new ExtractionQueueCoordinator(1);
    const state: StubState = {
      counts: new Map([[key, { turns: 1, retainedTurns: 0 }]]),
      claimed: new Set(),
      claimTurns: new Map(),
      claimedThisRun: new Set(),
      outcomes: [emptyOutcome(key)],
      drained: [],
    };
    const deps = makeDeps(state, queue);
    deps.lease = (ownerId) => {
      issuedOwners.push(ownerId);
      return {
        ownerId,
        pid: process.pid,
        host: hostname(),
        acquiredAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        leaseMs: 60_000,
      };
    };
    deps.drainKey = async (_drainKey, drainOptions) => {
      drainedOwners.push(drainOptions.ownerId);
      return emptyOutcome(key);
    };
    const scheduler = new BacklogScheduler(deps, { ownerId: "shared-label", pollMs: 3_600_000 });
    scheduler.start();
    try {
      await scheduler.tickForTest();
      await scheduler.settleForTest();
    } finally {
      await scheduler.stop();
    }
  }

  assert.notEqual(issuedOwners[0], issuedOwners[1]);
  assert.deepEqual([...new Set(drainedOwners)], [...new Set(issuedOwners)]);
});

test("startup drains existing claims and newly buffered sessions within the queue's concurrency", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const state: StubState = {
    counts: new Map([
      ["live-1", { turns: 3, retainedTurns: 0 }],
      ["live-2", { turns: 1, retainedTurns: 2 }],
    ]),
    claimed: new Set(["existing-claim"]),
    claimTurns: new Map([["existing-claim", 5]]),
    claimedThisRun: new Set(),
    outcomes: [
      emptyOutcome("existing-claim", { turnsAtStart: 5 }),
      emptyOutcome("live-1", { turnsAtStart: 3 }),
      emptyOutcome("live-2", { turnsAtStart: 3 }),
    ],
    drained: [],
  };
  const scheduler = new BacklogScheduler(makeDeps(state, queue), { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    // The first tick filled the concurrency bound; the next drains the rest.
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.deepEqual(
      state.drained.map((d) => d.key).sort(),
      ["existing-claim", "live-1", "live-2"],
      "startup covers existing claims AND unclaimed buffered work"
    );
    assert.ok(
      state.claimedThisRun.has("live-1") && state.claimedThisRun.has("live-2"),
      "unclaimed work went through the native claim"
    );
    const snap = scheduler.snapshot();
    assert.equal(snap.counters.processed, 3);
    assert.equal(snap.counters.claimed, 3);
  } finally {
    await scheduler.stop();
  }
});

test("an empty ack tombstone is authoritative: no resubmit, no recount", async () => {
  const queue = new ExtractionQueueCoordinator(1);
  const state: StubState = {
    // The live buffer still holds the OLD snapshot (no dirty save since the
    // drain acked) and the claim store holds the EMPTY tombstone.
    counts: new Map([["sess-a", { turns: 2, retainedTurns: 0 }]]),
    claimed: new Set(["sess-a"]),
    claimTurns: new Map([["sess-a", 0]]),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const scheduler = new BacklogScheduler(makeDeps(state, queue), { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.equal(state.drained.length, 0, "a tombstoned key is never resubmitted");
    assert.equal(scheduler.snapshot().counters.processed, 0);
    // No ingress: still nothing on the next tick.
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.equal(state.drained.length, 0);
  } finally {
    await scheduler.stop();
  }
});

test("new ingress consumes the tombstone and the key resumes draining", async () => {
  const queue = new ExtractionQueueCoordinator(1);
  const state: StubState = {
    counts: new Map([["sess-a", { turns: 2, retainedTurns: 0 }]]),
    claimed: new Set(["sess-a"]),
    claimTurns: new Map([["sess-a", 0]]),
    claimedThisRun: new Set(),
    outcomes: [emptyOutcome("sess-a", { turnsAtStart: 1, durableOutputCount: 1 })],
    drained: [],
  };
  const scheduler = new BacklogScheduler(makeDeps(state, queue), { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.equal(state.drained.length, 0);

    // New ingress: the live owner's save consumed the tombstone (native
    // handover path), so the key is unclaimed again with genuinely new work.
    state.claimed.delete("sess-a");
    state.claimTurns.delete("sess-a");
    state.counts.set("sess-a", { turns: 1, retainedTurns: 0 });
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.deepEqual(
      state.drained.map((d) => d.key),
      ["sess-a"],
      "the key resumes and drains exactly once"
    );
    assert.equal(scheduler.snapshot().counters.processed, 1);
  } finally {
    await scheduler.stop();
  }
});

test("failed and denied outcomes back off instead of busy-retrying, and are surfaced", async () => {
  const queue = new ExtractionQueueCoordinator(1);
  const state: StubState = {
    counts: new Map([["bad", { turns: 4, retainedTurns: 0 }]]),
    claimed: new Set(),
    claimTurns: new Map(),
    claimedThisRun: new Set(),
    outcomes: [
      emptyOutcome("bad", { status: "failed", turnsRemaining: 4, reason: "provider down" }),
      emptyOutcome("bad", {
        status: "deferred",
        turnsRemaining: 1,
        reason: "pinned_namespace_unavailable",
        denied: [{ reason: "pinned_namespace_unavailable", turns: 3 }],
      }),
    ],
    drained: [],
  };
  const deps = makeDeps(state, queue);
  // Frozen clock: backoff windows never elapse unless the test moves it.
  let nowMs = 1_000_000;
  const options: BacklogSchedulerOptions = {
    pollMs: 3_600_000,
    retryBaseMs: 60_000,
    retryMaxMs: 900_000,
    now: () => nowMs,
  };
  const scheduler = new BacklogScheduler(deps, options);
  scheduler.start();
  try {
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    const snap1 = scheduler.snapshot();
    assert.equal(snap1.counters.failed, 1, "the failure is counted");
    assert.equal(snap1.keys.find((k) => k.key === "bad")?.state, "backoff");
    // Backoff: an immediate re-tick must NOT resubmit (no busy retry).
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.equal(state.drained.length, 1, "no busy retry inside the backoff window");

    // Second submission (clock advanced past the backoff window) reports the
    // denial and flips the key state.
    nowMs = 2_000_000;
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    const snap2 = scheduler.snapshot();
    assert.deepEqual(snap2.counters.denied, { keys: 1, turns: 3 }, "denials are surfaced in counters");
    assert.equal(snap2.keys.find((k) => k.key === "bad")?.state, "denied");
    assert.equal(snap2.counters.processed, 0, "denied backlog is never counted processed");
    assert.deepEqual(snap2.keys.find((k) => k.key === "bad")?.reason, "pinned_namespace_unavailable");
  } finally {
    await scheduler.stop();
  }
});

test("the in-flight bound is the queue's own maxConcurrency", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const state: StubState = {
    counts: new Map([
      ["k1", { turns: 1, retainedTurns: 0 }],
      ["k2", { turns: 1, retainedTurns: 0 }],
      ["k3", { turns: 1, retainedTurns: 0 }],
    ]),
    claimed: new Set(),
    claimTurns: new Map(),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const deps = makeDeps(state, queue);
  const gates = new Map<string, () => void>();
  const started: string[] = [];
  const enteredWaiters = new Map<string, Promise<void>>();
  const enteredResolve = new Map<string, () => void>();
  const whenEntered = (key: string): Promise<void> => {
    const existing = enteredWaiters.get(key);
    if (existing) return existing;
    const { promise, resolve } = Promise.withResolvers<void>();
    enteredWaiters.set(key, promise);
    enteredResolve.set(key, resolve);
    return promise;
  };
  const markEntered = (key: string): void => {
    whenEntered(key);
    enteredResolve.get(key)?.();
  };
  const scheduler = new BacklogScheduler(
    {
      ...deps,
      drainKey: async (key) => {
        started.push(key);
        markEntered(key);
        await new Promise<void>((resolve) => gates.set(key, resolve));
        const outcome = emptyOutcome(key);
        state.drained.push({ key, outcome });
        // A drained claim tombstones (no pending turns left to list).
        state.claimTurns.set(key, 0);
        return outcome;
      },
    },
    { pollMs: 3_600_000 }
  );
  scheduler.start();
  try {
    // start()'s initial tick submits up to the bound; drainKey entry is the
    // deterministic signal (no wall-clock waits).
    await whenEntered("k1");
    await whenEntered("k2");
    assert.equal(started.length, 2, "only maxConcurrency submissions are outstanding");
    assert.deepEqual(scheduler.snapshot().inFlight.sort(), ["k1", "k2"]);
    gates.get("k1")?.();
    // No tick here: the freed slot takes the next candidate itself.
    await whenEntered("k3");
    assert.equal(started.length, 3, "a settled slot lets the next candidate submit");
    gates.get("k2")?.();
    gates.get("k3")?.();
    await scheduler.settleForTest();
  } finally {
    await scheduler.stop();
  }
});

test("stop returns within its settle bound and names a drain that ignores abort", async () => {
  const queue = new ExtractionQueueCoordinator(1);
  const state: StubState = {
    counts: new Map([["stuck-key", { turns: 3, retainedTurns: 0 }]]),
    claimed: new Set(),
    claimTurns: new Map(),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const entered = Promise.withResolvers<void>();
  const forever = new Promise<DrainSessionOutcome>(() => {});
  const scheduler = new BacklogScheduler(
    {
      ...makeDeps(state, queue),
      // Ignores options.signal entirely: the shape that held a daemon stop
      // until the 700 s systemd kill.
      drainKey: async () => {
        entered.resolve();
        return forever;
      },
    },
    { pollMs: 3_600_000, stopSettleTimeoutMs: 50 }
  );
  const warnings: string[] = [];
  const originalWarn = log.warn;
  log.warn = (msg: string) => {
    warnings.push(msg);
  };
  try {
    scheduler.start();
    await scheduler.tickForTest();
    await entered.promise;
    const outcome = await Promise.race([
      scheduler.stop().then(() => "returned"),
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 2_000)),
    ]);
    assert.equal(outcome, "returned", "stop must not wait forever on a drain that ignores abort");
    assert.ok(
      warnings.some((w) => w.includes("stuck-key")),
      `the stuck key is named in a warning: ${JSON.stringify(warnings)}`
    );
  } finally {
    log.warn = originalWarn;
  }
});

test("stop aborts in-flight drains; a fresh start resumes the still-claimed backlog", async () => {
  const queue = new ExtractionQueueCoordinator(1);
  const state: StubState = {
    counts: new Map([["slow", { turns: 9, retainedTurns: 0 }]]),
    claimed: new Set(),
    claimTurns: new Map(),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const deps = makeDeps(state, queue);
  const observedSignals: AbortSignal[] = [];
  const entered = Promise.withResolvers<void>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const scheduler = new BacklogScheduler(
    {
      ...deps,
      drainKey: async (key, options) => {
        observedSignals.push(options.signal);
        entered.resolve();
        await gate;
        return emptyOutcome(key, { status: "failed", turnsRemaining: 9, reason: "aborted" });
      },
    },
    { pollMs: 3_600_000 }
  );
  scheduler.start();
  await scheduler.tickForTest();
  await entered.promise;
  const stopping = scheduler.stop();
  release();
  await stopping;
  assert.equal(observedSignals[0]?.aborted, true, "stop aborts in-flight drains");
  assert.equal(scheduler.snapshot().inFlight.length, 0);
  // A fresh scheduler over the same (still-claimed) backlog resumes it.
  const second = new BacklogScheduler(
    {
      ...deps,
      drainKey: async (key) => {
        const outcome = emptyOutcome(key, { turnsAtStart: 9 });
        state.drained.push({ key, outcome });
        // A drained claim tombstones (no pending turns left to list).
        state.claimTurns.set(key, 0);
        return outcome;
      },
    },
    { pollMs: 3_600_000 }
  );
  second.start();
  try {
    await second.tickForTest();
    await second.settleForTest();
    assert.deepEqual(
      state.drained.map((d) => d.key),
      ["slow"],
      "a restart resumes the backlog"
    );
  } finally {
    await second.stop();
  }
});

// ── Real wiring: scheduler over a real orchestrator (native claim path) ────

test("reclaimable empty entries do not put an active chat under entry pressure", async () => {
  const state: StubState = {
    counts: new Map(["default", "done", "idle", "chat"].map((key) => [key, { turns: key === "chat" ? 1 : 0, retainedTurns: 0 }])),
    claimed: new Set(), claimTurns: new Map(), claimedThisRun: new Set(), outcomes: [], drained: [],
  };
  const scheduler = new BacklogScheduler({
    ...makeDeps(state, new ExtractionQueueCoordinator(1)),
    maxSessions: () => 5,
    isLiveKeyActive: () => true,
  });
  scheduler.start();
  try {
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.equal(state.drained.length, 0);
  } finally {
    await scheduler.stop();
  }
});

for (const bufferSessionWalEnabled of [false, true]) {
  test(`idle drain respects a persisted-only exchange after initial load (WAL=${bufferSessionWalEnabled})`, async () => {
    const memoryDir = await mkTempMemoryDir("backlog-sched-external");
    const orch = new Orchestrator(makeHarmonicLifecycleConfig(memoryDir, { bufferSessionWalEnabled }));
    const calls = stubExtraction(orch, () => singleFactResult("The project uses blue widgets."));
    let now = Date.now();
    const scheduler = wireBacklogScheduler(orch, { minIdleMs: 60_000, now: () => now });
    try {
      await orch.buffer.load();
      await orch.storage.saveBufferSession("external", {
        turns: [turn("The project uses blue widgets.", "external", new Date(now).toISOString())],
        lastExtractionAt: null, extractionCount: 0,
      });
      assert.equal(orch.buffer.getTurns("external").length, 0);
      scheduler.start();
      await scheduler.tickForTest();
      await scheduler.settleForTest();
      assert.equal(calls.length, 0);
      now = Date.now() + 60_000;
      await scheduler.tickForTest();
      await scheduler.settleForTest();
      assert.equal(calls.length, 1);
    } finally {
      await scheduler.stop();
      await orch.destroy();
      await cleanupDir(memoryDir);
    }
  });
}

test("idle drain waits a full window after the newest turn, then batches both exchanges", async () => {
  const memoryDir = await mkTempMemoryDir("backlog-sched-idle");
  const orch = new Orchestrator(makeHarmonicLifecycleConfig(memoryDir));
  const calls = stubExtraction(orch, () => singleFactResult("The project uses blue widgets."));
  const key = "agent:main:chat";
  let now = Date.now();
  const scheduler = wireBacklogScheduler(orch, { minIdleMs: 60_000, now: () => now });
  try {
    const earlier = new Date(now - 90_000).toISOString();
    const latest = new Date(now).toISOString();
    await orch.buffer.addTurn(key, turn("Which widgets does the project use?", key, earlier));
    await orch.buffer.addTurn(key, { ...turn("Blue widgets.", key, earlier), role: "assistant" });
    await orch.buffer.addTurn(key, turn("How many?", key, latest));
    await orch.buffer.addTurn(key, { ...turn("Three.", key, latest), role: "assistant" });
    await orch.buffer.save();
    now += 59_999;
    scheduler.start();
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.equal(calls.length, 0);
    now += 1;
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 4);
  } finally {
    await scheduler.stop();
    await orch.destroy();
    await cleanupDir(memoryDir);
  }
});

test("a wired scheduler drains real backlog and resumes after tombstone-consuming ingress", async () => {
  const memoryDir = await mkTempMemoryDir("backlog-sched-wired");
  let orchestrator: Orchestrator | undefined;
  try {
    orchestrator = new Orchestrator(
      makeHarmonicLifecycleConfig(memoryDir, { extractionMinChars: 0, extractionMinUserTurns: 1 })
    );
    const calls = stubExtraction(orchestrator, (turns) => singleFactResult(`fact for ${turns[0]?.content ?? "empty"}`));
    const scheduler = wireBacklogScheduler(orchestrator, { pollMs: 3_600_000 });
    try {
      await orchestrator.buffer.addTurn("wired-1", turn("wired one", "wired-1"));
      await orchestrator.buffer.addTurn("wired-2", turn("wired two", "wired-2"));
      await orchestrator.buffer.save();

      scheduler.start();
      // Concurrency 1: tick/settle until both sessions drained (bounded loop,
      // each iteration an await — no wall-clock waits).
      for (let attempt = 0; attempt < 4 && scheduler.snapshot().counters.processed < 2; attempt += 1) {
        await scheduler.tickForTest();
        await scheduler.settleForTest();
      }
      assert.equal(scheduler.snapshot().counters.processed, 2, "both persisted sessions drained");
      assert.equal(calls.length, 2);
      // The native claim path: session files gone, empty tombstones remain.
      const liveFiles = await orchestrator.storage.loadBuffer();
      assert.equal(liveFiles.entries?.["wired-1"]?.turns.length ?? 0, 0, "the drained session file is consumed");
      const claims = orchestrator.storage.bufferDrainClaims();
      const listed = await claims.list();
      assert.deepEqual(listed.map((l) => l.turnCount).sort(), [0, 0], "both claims are empty tombstones");

      // New ingress: the live save consumes the tombstone natively; the
      // scheduler resumes the key and drains exactly the new turn.
      await orchestrator.buffer.addTurn("wired-1", turn("wired three", "wired-1", "2026-11-01T00:05:00.000Z"));
      await orchestrator.buffer.save();
      for (let attempt = 0; attempt < 4 && scheduler.snapshot().counters.processed < 3; attempt += 1) {
        await scheduler.tickForTest();
        await scheduler.settleForTest();
      }
      assert.equal(scheduler.snapshot().counters.processed, 3, "ingress after the tombstone resumes draining");
      assert.equal(calls.length, 3);
      assert.deepEqual(
        calls[2]?.map((t) => t.content),
        ["wired three"],
        "only the genuinely new turn extracts — drained turns never resurrect"
      );
    } finally {
      await scheduler.stop();
    }
  } finally {
    await orchestrator?.destroy().catch(() => undefined);
    await cleanupDir(memoryDir);
  }
});

// ── Real wiring: full cap cycle (fill → refuse → drain → admit) ─────────────

test("a full session cap admits a new durable session after the backlog drains", async () => {
  // Real production SmartBuffer admission, real backlog scheduler/drain and
  // the real persistence path (session files → drain claims → memory files).
  // The extraction MODEL is a test double: it records the exact turn slice it
  // is asked to extract and derives one fact from the first turn's content —
  // every durability, admission and clearing decision below is production code.
  const memoryDir = await mkTempMemoryDir("backlog-cap-cycle");
  let orchestrator: Orchestrator | undefined;
  try {
    orchestrator = new Orchestrator(
      makeHarmonicLifecycleConfig(memoryDir, {
        extractionMinChars: 0,
        extractionMinUserTurns: 1,
        bufferMaxSessions: 4, // + the legacy `default` sentinel entry: 3 durable slots
      })
    );
    const calls = stubExtraction(orchestrator, (turns) => singleFactResult(`cap-cycle fact for ${turns[0]?.content ?? "empty"}`));
    const buffer = orchestrator.buffer;
    const defaultNamespace = orchestrator.config.defaultNamespace;

    // Mirrors production ingestion (turn-ingestion.ts): accepted captures are
    // pinned BEFORE bounded admission, so the cap applies to real durable work.
    const pinned = (key: string, content: string): BufferTurn => ({
      ...turn(content, key),
      acceptedCapture: true,
      writeNamespaceOverride: defaultNamespace,
    });
    const capture = async (key: string, content: string): Promise<void> => {
      const outcome = await buffer.addTurnBounded(key, pinned(key, content));
      assert.notEqual(outcome, null, `${key} admitted below the cap`);
      await buffer.flushPendingSave({ throwOnFailure: true });
    };
    await capture("cap-1", "alpha one");
    await capture("cap-2", "beta two");
    await capture("cap-3", "gamma three");

    // The cap genuinely bites: a fourth durable session is refused, never
    // evicted (#3251).
    assert.equal(
      await orchestrator.buffer.addTurnBounded("cap-4", turn("delta four", "cap-4")),
      null,
      "a fourth session is refused at the cap"
    );

    const scheduler = wireBacklogScheduler(orchestrator, { pollMs: 3_600_000 });
    try {
      scheduler.start();
      for (let attempt = 0; attempt < 6 && scheduler.snapshot().counters.processed < 3; attempt += 1) {
        await scheduler.tickForTest();
        await scheduler.settleForTest();
      }
      assert.equal(scheduler.snapshot().counters.processed, 3, "all three sessions drained");
      assert.equal(scheduler.snapshot().counters.durableOutputs, 3, "one durable output per session");
      assert.equal(calls.length, 3, "the model double saw one turn slice per session");

      // Durable extraction kept the content: each session's fact is on disk.
      for (const source of ["alpha one", "beta two", "gamma three"]) {
        const hits = await memoryFilesContaining(memoryDir, `cap-cycle fact for ${source}`);
        assert.ok(hits.length > 0, `content of the drained session was lost: ${source}`);
      }


      // The source turns are cleared from both the durable claim and the live
      // SmartBuffer; the claim tombstones remain until a later owner save.
      const claims = orchestrator.storage.bufferDrainClaims();
      assert.deepEqual(
        (await claims.list()).map((l) => l.turnCount).sort(),
        [0, 0, 0],
        "all drained claims are empty tombstones"
      );
      for (const key of ["cap-1", "cap-2", "cap-3"]) {
        assert.deepEqual(orchestrator.buffer.getTurns(key), [], `${key} stale source turns cleared in memory`);
      }

      const admitted = await orchestrator.buffer.addTurnBounded("cap-4", pinned("cap-4", "delta four"));
      assert.notEqual(admitted, null, "a fully drained backlog frees cap slots for a new session");
    } finally {
      await scheduler.stop();
    }
  } finally {
    await orchestrator?.destroy().catch(() => undefined);
    await cleanupDir(memoryDir);
  }
});


test("same-key accepted ingress during extraction survives owner-fenced reconciliation", async () => {
  const memoryDir = await mkTempMemoryDir("backlog-drain-ingress-race");
  let orchestrator: Orchestrator | undefined;
  try {
    orchestrator = new Orchestrator(
      makeHarmonicLifecycleConfig(memoryDir, { extractionMinChars: 0, extractionMinUserTurns: 1 })
    );
    const buffer = orchestrator.buffer;
    const namespace = orchestrator.config.defaultNamespace;
    const key = "race-session";
    const oldTurn: BufferTurn = {
      ...turn("original captured turn", key),
      acceptedCapture: true,
      writeNamespaceOverride: namespace,
    };
    const newerTurn: BufferTurn = {
      ...turn("new accepted turn during drain", key, "2026-11-02T00:00:00.000Z"),
      acceptedCapture: true,
      writeNamespaceOverride: namespace,
      principalOverride: "principal-race",
    };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let firstExtraction = true;
    const calls = stubExtraction(orchestrator, async (turns) => {
      if (firstExtraction) {
        firstExtraction = false;
        entered.resolve();
        await release.promise;
      }
      return singleFactResult(`race fact for ${turns[0]?.content ?? "empty"}`);
    });

    assert.notEqual(await buffer.addTurnBounded(key, oldTurn), null);
    await buffer.flushPendingSave({ throwOnFailure: true });
    let now = 0;
    const scheduler = wireBacklogScheduler(orchestrator, {
      ownerId: "race-owner",
      pollMs: 3_600_000,
      retryBaseMs: 1,
      retryMaxMs: 1,
      now: () => now,
    });
    try {
      scheduler.start();
      await entered.promise;
      assert.equal(
        await orchestrator.storage.bufferDrainClaims().drainedTurnsForOwner(key, "not-race-owner"),
        null,
        "another owner cannot authorize live-buffer reconciliation"
      );

      // Live ingress saves into the owned claim while the model is still
      // extracting its original snapshot.
      assert.notEqual(await buffer.addTurnBounded(key, newerTurn), null);
      await buffer.flushPendingSave({ throwOnFailure: true });
      release.resolve();
      await scheduler.settleForTest();

      const pending = await orchestrator.storage.bufferDrainClaims().load(key);
      assert.deepEqual(
        pending?.entry.turns.map((item) => item.content),
        ["new accepted turn during drain"],
        "the extracted source is removed while newer accepted ingress remains durable"
      );
      assert.equal(pending?.entry.turns[0]?.principalOverride, "principal-race");
      assert.equal(pending?.entry.turns[0]?.writeNamespaceOverride, namespace);
      assert.equal((await memoryFilesContaining(memoryDir, "race fact for original captured turn")).length, 1);

      now = 2;
      await scheduler.tickForTest();
      await scheduler.settleForTest();
      assert.equal(scheduler.snapshot().counters.processed, 1, "the newer turn also drains");
      assert.deepEqual(calls.map((batch) => batch.map((item) => item.content)), [
        ["original captured turn"],
        ["new accepted turn during drain"],
      ]);
      assert.equal(calls[1]?.[0]?.principalOverride, "principal-race");
      assert.equal(calls[1]?.[0]?.writeNamespaceOverride, namespace);
      assert.equal((await memoryFilesContaining(memoryDir, "race fact for original captured turn")).length, 1);
      assert.equal((await memoryFilesContaining(memoryDir, "race fact for new accepted turn during drain")).length, 1);
      assert.equal(scheduler.snapshot().counters.durableOutputs, 1);
    } finally {
      release.resolve();
      await scheduler.stop();
    }
  } finally {
    await orchestrator?.destroy().catch(() => undefined);
    await cleanupDir(memoryDir);
  }
});



test("a drain tombstones every identical accepted occurrence before live-buffer reconciliation", async () => {
  const memoryDir = await mkTempMemoryDir("buffer-reconcile-identical-turns");
  let orchestrator: Orchestrator | undefined;
  try {
    orchestrator = new Orchestrator(makeHarmonicLifecycleConfig(memoryDir));
    const buffer = orchestrator.buffer;
    const key = "duplicate-session";
    const duplicate = turn("identical accepted occurrence", key);
    const newer = {
      ...turn("new live turn after duplicate drain", key, "2026-11-05T00:00:00.000Z"),
      acceptedCapture: true,
      writeNamespaceOverride: orchestrator.config.defaultNamespace,
    };
    const claims = orchestrator.storage.bufferDrainClaims();
    const now = new Date().toISOString();
    const lease: DrainLease = {
      ownerId: "duplicate-owner",
      pid: process.pid,
      host: hostname(),
      acquiredAt: now,
      heartbeatAt: now,
      leaseMs: 60_000,
    };

    await buffer.addTurn(key, duplicate);
    await buffer.addTurn(key, duplicate);
    await buffer.flushPendingSave({ throwOnFailure: true });
    assert.deepEqual(buffer.getTurns(key), [duplicate, duplicate]);
    assert.equal(await claims.claimFromSessionFile(key, lease), "claimed");
    const claimed = await claims.load(key);
    assert.ok(claimed);
    assert.deepEqual(claimed.entry.turns, [duplicate, duplicate]);

    await claims.writeEntry(key, lease.ownerId, { turns: [], lastExtractionAt: null, extractionCount: 0 }, claimed.entry);
    assert.deepEqual(await claims.drainedTurns(key), { turns: markers([duplicate, duplicate]), retainedTurns: [] });
    assert.equal(await claims.ack(key, lease.ownerId), "acked");

    assert.notEqual(await buffer.addTurnBounded(key, newer), null);
    await buffer.flushPendingSave({ throwOnFailure: true });
    assert.deepEqual(buffer.getTurns(key), [newer]);
    assert.deepEqual((await orchestrator.storage.loadBuffer()).entries?.[key]?.turns, [newer]);
  } finally {
    await orchestrator?.destroy().catch(() => undefined);
    await cleanupDir(memoryDir);
  }
});

test("ambiguous identical active and retained turns remain pending after cross-list progress", async () => {
  const memoryDir = await mkTempMemoryDir("buffer-reconcile-cross-list-duplicates");
  let orchestrator: Orchestrator | undefined;
  try {
    orchestrator = new Orchestrator(makeHarmonicLifecycleConfig(memoryDir));
    const buffer = orchestrator.buffer;
    const claims = orchestrator.storage.bufferDrainClaims();
    const key = "cross-list-duplicates";
    const same = turn("same occurrence identity in both lists", key);
    const now = new Date().toISOString();
    const lease: DrainLease = {
      ownerId: "cross-list-owner",
      pid: process.pid,
      host: hostname(),
      acquiredAt: now,
      heartbeatAt: now,
      leaseMs: 60_000,
    };

    await buffer.addTurn(key, same);
    await buffer.retainDeferredTurns(key, [same], 10, [same]);
    await buffer.flushPendingSave({ throwOnFailure: true });
    assert.deepEqual(buffer.getTurns(key), [same, same]);
    assert.equal(await claims.claimFromSessionFile(key, lease), "claimed");
    const claim = await claims.load(key);
    assert.ok(claim);
    assert.deepEqual(claim.entry.turns, [same]);
    assert.deepEqual(claim.entry.retainedTurns, [same]);

    // One indistinguishable copy survives in the opposite list. Progress
    // alone cannot prove whether that is the active or retained occurrence.
    await claims.writeEntry(
      key,
      lease.ownerId,
      { turns: [], retainedTurns: [same], lastExtractionAt: null, extractionCount: 0 },
      claim.entry,
    );
    const drained = await claims.drainedTurnsForOwner(key, lease.ownerId);
    assert.deepEqual(drained, { turns: [], retainedTurns: [] });
    assert.deepEqual(
      (await claims.load(key))?.entry,
      { turns: [same], retainedTurns: [same], lastExtractionAt: null, extractionCount: 0 },
      "both original source-list occurrences remain pending when provenance is ambiguous",
    );
    assert.ok(drained);
    await buffer.save({ key, drained });
    assert.deepEqual(buffer.getTurns(key), [same, same]);
  } finally {
    await orchestrator?.destroy().catch(() => undefined);
    await cleanupDir(memoryDir);
  }
});

test("claim tombstones clear identical active and retained copies on live save", async () => {
  const memoryDir = await mkTempMemoryDir("buffer-reconcile-retained-provenance");
  let orchestrator: Orchestrator | undefined;
  try {
    orchestrator = new Orchestrator(makeHarmonicLifecycleConfig(memoryDir));
    const buffer = orchestrator.buffer;
    const key = "retained-session";
    const source = turn("same source identity", key);
    const newer = {
      ...turn("new live turn", key, "2026-11-04T00:00:00.000Z"),
      acceptedCapture: true,
      writeNamespaceOverride: orchestrator.config.defaultNamespace,
    };
    const claims = orchestrator.storage.bufferDrainClaims();
    const now = new Date().toISOString();
    const lease: DrainLease = {
      ownerId: "retained-owner",
      pid: process.pid,
      host: hostname(),
      acquiredAt: now,
      heartbeatAt: now,
      leaseMs: 60_000,
    };

    await buffer.addTurn(key, source);
    await buffer.retainDeferredTurns(key, [source]);
    assert.deepEqual(buffer.getTurns(key), [source, source]);
    assert.equal(await claims.claimFromSessionFile(key, lease), "claimed");
    const claimed = await claims.load(key);
    assert.ok(claimed);
    assert.deepEqual(claimed.entry, {
      turns: [source],
      retainedTurns: [source],
      lastExtractionAt: null,
      extractionCount: 0,
    });
    await claims.writeEntry(key, lease.ownerId, { turns: [], lastExtractionAt: null, extractionCount: 0 }, claimed.entry);
    assert.deepEqual(await claims.drainedTurns(key), { turns: markers([source]), retainedTurns: markers([source]) });
    assert.equal(await claims.ack(key, lease.ownerId), "acked");

    // A new same-key save consumes the tombstone through BufferSessionFiles.
    assert.notEqual(await buffer.addTurnBounded(key, newer), null);
    await buffer.flushPendingSave({ throwOnFailure: true });
    assert.deepEqual(buffer.getTurns(key), [newer]);
    assert.deepEqual(buffer.getRetainedDeferredTurns(key), []);
    const persisted = await orchestrator.storage.loadBuffer();
    assert.deepEqual(persisted.entries?.[key]?.turns, [newer]);
    assert.equal(persisted.entries?.[key]?.retainedTurns, undefined);
  } finally {
    await orchestrator?.destroy().catch(() => undefined);
    await cleanupDir(memoryDir);
  }
});
test("a lease takeover after the drained snapshot cannot erase newer scoped ingress", async () => {
  const memoryDir = await mkTempMemoryDir("backlog-takeover-reconcile");
  let orchestrator: Orchestrator | undefined;
  try {
    orchestrator = new Orchestrator(makeHarmonicLifecycleConfig(memoryDir));
    const buffer = orchestrator.buffer;
    const claims = orchestrator.storage.bufferDrainClaims();
    const key = "takeover-session";
    const oldTurn: BufferTurn = {
      ...turn("old drained turn", key),
      acceptedCapture: true,
      writeNamespaceOverride: orchestrator.config.defaultNamespace,
    };
    const newerTurn: BufferTurn = {
      ...turn("new accepted turn", key, "2026-11-03T00:00:00.000Z"),
      acceptedCapture: true,
      writeNamespaceOverride: orchestrator.config.defaultNamespace,
      principalOverride: "new-owner-principal",
    };
    const lease = (ownerId: string): DrainLease => {
      const now = new Date().toISOString();
      return { ownerId, pid: process.pid, host: hostname(), acquiredAt: now, heartbeatAt: now, leaseMs: 60_000 };
    };

    assert.notEqual(await buffer.addTurnBounded(key, oldTurn), null);
    await buffer.flushPendingSave({ throwOnFailure: true });
    assert.equal(await claims.claimFromSessionFile(key, lease("owner-one")), "claimed");
    const claimed = await claims.load(key);
    assert.ok(claimed);
    await claims.writeEntry(
      key,
      "owner-one",
      { turns: [], lastExtractionAt: null, extractionCount: 0 },
      claimed.entry
    );
    const ownerOneSnapshot = await claims.drainedTurnsForOwner(key, "owner-one");
    assert.deepEqual(ownerOneSnapshot, { turns: markers([oldTurn]), retainedTurns: [] });
    assert.ok(ownerOneSnapshot);

    // Simulate takeover after the old owner's fenced read but before its
    // serialized live-buffer mutation. Progress is monotonic and identities
    // are list-specific, so applying this snapshot cannot erase newer work.
    await claims.releaseLease(key, "owner-one");
    assert.equal(await claims.adopt(key, lease("owner-two")), "adopted");
    assert.notEqual(await buffer.addTurnBounded(key, newerTurn), null);
    await buffer.flushPendingSave({ throwOnFailure: true });
    await buffer.save({ key, drained: ownerOneSnapshot });
    assert.deepEqual(buffer.getTurns(key), [], "the old in-memory entry remains handed to the claim");

    const afterIngress = await claims.load(key);
    assert.deepEqual(afterIngress?.entry.turns, [newerTurn]);
    assert.equal(afterIngress?.entry.turns[0]?.principalOverride, "new-owner-principal");
    assert.equal(afterIngress?.entry.turns[0]?.writeNamespaceOverride, orchestrator.config.defaultNamespace);
  } finally {
    await orchestrator?.destroy().catch(() => undefined);
    await cleanupDir(memoryDir);
  }
});
test("a claim decision unsettled mid-rename keeps the key reserved until it settles", async () => {
  const queue = new ExtractionQueueCoordinator(1);
  const state: StubState = {
    counts: new Map([["racy", { turns: 2, retainedTurns: 0 }]]),
    claimed: new Set(),
    claimTurns: new Map(),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const deps = makeDeps(state, queue);
  let releaseClaim!: () => void;
  const claimGate = new Promise<void>((resolve) => {
    releaseClaim = resolve;
  });
  const decisionSettled = Promise.withResolvers<void>();
  const liveRuns: string[] = [];
  const scheduler = new BacklogScheduler(
    {
      ...deps,
      claims: {
        ...deps.claims,
        // Pause the claim decision AFTER the synchronous reservation.
        claimFromSessionFile: async (key) => {
          await claimGate;
          state.claimedThisRun.add(key);
          decisionSettled.resolve();
          return "claimed";
        },
      },
      drainKey: async (key) => {
        liveRuns.push(`drain:${key}`);
        const outcome = emptyOutcome(key, { turnsAtStart: 2 });
        state.drained.push({ key, outcome });
        return outcome;
      },
    },
    { pollMs: 3_600_000 }
  );
  scheduler.start();
  try {
    await scheduler.tickForTest();
    // The decision is unsettled: the reservation is held and visible.
    assert.deepEqual(scheduler.snapshot().reservedKeys, ["racy"]);
    // A live task enqueued for the same key cannot start past the gate while
    // the reservation is held (selection skips reserved keys — proven in the
    // queue suite; here the fence is observable through the live stub too).
    assert.equal(
      queue.enqueue(
        async () => {
          liveRuns.push("live:racy");
        },
        { key: "racy" }
      ),
      true
    );
    assert.equal(liveRuns.length, 0, "no live or drain work runs before the decision settles");
    // The decision settles: reservation released, drain runs; the live task
    // (a real pipeline's gate self-skips claimed keys) settles before it.
    releaseClaim();
    await decisionSettled.promise;
    await scheduler.settleForTest();
    assert.equal(state.claimedThisRun.has("racy"), true, "the claim decision completed");
    assert.ok(liveRuns.includes("drain:racy"), "the drain ran after the decision");
    assert.deepEqual(scheduler.snapshot().reservedKeys, [], "the reservation was released with the decision");
  } finally {
    releaseClaim();
    await scheduler.stop();
  }
});

test("stop during a pending discovery submit: no drain runs, restart handles it", async () => {
  const queue = new ExtractionQueueCoordinator(1);
  const state: StubState = {
    counts: new Map([["late", { turns: 1, retainedTurns: 0 }]]),
    claimed: new Set(),
    claimTurns: new Map(),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const deps = makeDeps(state, queue);
  let releaseList!: () => void;
  const listGate = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  const entered = Promise.withResolvers<void>();
  const scheduler = new BacklogScheduler(
    {
      ...deps,
      claims: {
        ...deps.claims,
        list: async () => {
          await listGate;
          return deps.claims.list();
        },
      },
      drainKey: async (key) => {
        entered.resolve();
        state.drained.push({ key, outcome: emptyOutcome(key) });
        return emptyOutcome(key);
      },
    },
    { pollMs: 3_600_000 }
  );
  scheduler.start();
  const stopping = scheduler.stop();
  releaseList();
  await stopping;
  await Promise.race([entered.promise, new Promise((r) => setTimeout(r, 0))]);
  assert.equal(state.drained.length, 0, "no drain may run after stop, even when discovery was pending");
  assert.equal(scheduler.snapshot().inFlight.length, 0);
  void entered;
});

test("a discovery failure must not reject into the detached tick; the next poll retries", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const state: StubState = {
    counts: new Map([["live-1", { turns: 1, retainedTurns: 0 }]]),
    claimed: new Set(),
    claimTurns: new Map(),
    claimedThisRun: new Set(),
    outcomes: [emptyOutcome("live-1", { turnsAtStart: 1 })],
    drained: [],
  };
  const deps = makeDeps(state, queue);
  let failures = 0;
  deps.claims.listPage = async () => {
    failures += 1;
    if (failures === 1) throw Object.assign(new Error("EACCES: claims dir"), { code: "EACCES" });
    return { entries: [] };
  };
  const scheduler = new BacklogScheduler(deps, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    // start() detaches the first tick: a discovery failure must be caught and
    // logged, never surface as an unhandled rejection that kills the server.
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    // The scheduler is still alive: the next poll discovers and drains.
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.equal(state.drained.length, 1, "the scheduler recovers on the next poll");
  } finally {
    await scheduler.stop();
  }
});

test("a thrown drain leaves the claim intact, counts failed, and backs off", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const state: StubState = {
    counts: new Map([["throwing-1", { turns: 2, retainedTurns: 0 }]]),
    claimed: new Set(),
    claimTurns: new Map(),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const deps = makeDeps(state, queue);
  deps.drainKey = async (key) => {
    state.drained.push({ key, outcome: emptyOutcome(key) });
    throw new Error("provider exploded");
  };
  const scheduler = new BacklogScheduler(deps, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.equal(state.drained.length, 1, "the drain attempt ran");
    const snapshot = scheduler.snapshot();
    assert.equal(snapshot.counters.failed, 1, "a thrown drain counts failed");
    const keyState = snapshot.keys.find((entry) => entry.key === "throwing-1");
    assert.equal(keyState?.state, "backoff", "the key backs off for a later attempt");
    assert.equal(state.claimTurns.get("throwing-1"), 2, "the claim content is intact in the store");
  } finally {
    await scheduler.stop();
  }
});

test("a deferred outcome without a denial report backs off but never counts denied", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const state: StubState = {
    counts: new Map([["deferred-1", { turns: 1, retainedTurns: 0 }]]),
    claimed: new Set(),
    claimTurns: new Map(),
    claimedThisRun: new Set(),
    outcomes: [
      {
        key: "deferred-1",
        status: "deferred",
        turnsAtStart: 1,
        turnsRemaining: 1,
        persistedCount: 0,
        durableOutputCount: 0,
        reason: "provider_circuit_open",
      },
    ],
    drained: [],
  };
  const scheduler = new BacklogScheduler(makeDeps(state, queue), { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    const snapshot = scheduler.snapshot();
    const keyState = snapshot.keys.find((entry) => entry.key === "deferred-1");
    assert.equal(keyState?.state, "backoff", "a provider deferral is a backoff, not a denial");
    assert.deepEqual(snapshot.counters.denied, { keys: 0, turns: 0 }, "no denied turns without a denial report");
    assert.equal(snapshot.counters.failed, 0);
  } finally {
    await scheduler.stop();
  }
});

test("a claim creation failure is caught: failed counter, backoff, no crash", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const state: StubState = {
    counts: new Map([["enospc-1", { turns: 1, retainedTurns: 0 }]]),
    claimed: new Set(),
    claimTurns: new Map(),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const deps = makeDeps(state, queue);
  deps.claims.claimFromSessionFile = async () => {
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  };
  const scheduler = new BacklogScheduler(deps, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    // The detached submission must swallow the claim failure: no unhandled
    // rejection, the scheduler stays alive.
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    const snapshot = scheduler.snapshot();
    assert.equal(snapshot.counters.failed, 1, "the claim failure counts failed");
    const keyState = snapshot.keys.find((entry) => entry.key === "enospc-1");
    assert.equal(keyState?.state, "backoff", "the key backs off for a later attempt");
    assert.equal(state.drained.length, 0, "nothing drained without a claim");
  } finally {
    await scheduler.stop();
  }
});

test("a zero concurrency limit disables submissions (the documented '0 disables' contract)", async () => {
  const queue = new ExtractionQueueCoordinator(1);
  const state: StubState = {
    counts: new Map([["live-1", { turns: 1, retainedTurns: 0 }]]),
    claimed: new Set(["live-1"]),
    claimTurns: new Map([["live-1", 1]]),
    claimedThisRun: new Set(),
    outcomes: [emptyOutcome("live-1", { turnsAtStart: 1 })],
    drained: [],
  };
  // A queue that reports a zero limit: the scheduler must submit nothing
  // rather than treat the limit as "one slot".
  Object.defineProperty(queue, "maxConcurrency", { get: () => 0 });
  const scheduler = new BacklogScheduler(makeDeps(state, queue), { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.equal(state.drained.length, 0, "a zero limit submits nothing");
    assert.equal(state.outcomes.length, 1, "the pending outcome is untouched");
  } finally {
    await scheduler.stop();
  }
});

test("a discovery failure after the page was listed does not lose the page", async () => {
  const queue = new ExtractionQueueCoordinator(1);
  const claimKeys: string[] = [];
  for (let i = 1; i <= 17; i += 1) claimKeys.push("claim-" + String(i).padStart(2, "0"));
  const state: StubState = {
    counts: new Map(claimKeys.map((key) => [key, { turns: 1, retainedTurns: 0 }])),
    claimed: new Set(claimKeys),
    claimTurns: new Map(claimKeys.map((key) => [key, 1])),
    claimedThisRun: new Set(),
    outcomes: claimKeys.map((key) => emptyOutcome(key, { turnsAtStart: 1 })),
    drained: [],
  };
  const deps = makeDeps(state, queue);
  let failLiveCounts = true;
  deps.liveBufferCounts = () => {
    // The page is already listed when this read fails — the cursor moved.
    if (failLiveCounts) {
      failLiveCounts = false;
      throw new Error("EIO: buffer counts");
    }
    return state.counts;
  };
  const scheduler = new BacklogScheduler(deps, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    // start() detaches the first tick: it lists the page (cursor moves) and
    // then the live-count read fails.
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.deepEqual(
      state.drained.map((entry) => entry.key).slice(0, 16),
      claimKeys.slice(0, 16),
      "the listed page drains on the next pass, in page order"
    );
  } finally {
    await scheduler.stop();
  }
});

test("claims past the concurrency bound keep their turn, in page order", async () => {
  const queue = new ExtractionQueueCoordinator(1);
  const claimKeys: string[] = [];
  for (let i = 1; i <= 17; i += 1) claimKeys.push("claim-" + String(i).padStart(2, "0"));
  const state: StubState = {
    counts: new Map(claimKeys.map((key) => [key, { turns: 1, retainedTurns: 0 }])),
    claimed: new Set(),
    claimTurns: new Map(),
    claimedThisRun: new Set(),
    outcomes: claimKeys.map((key) => emptyOutcome(key, { turnsAtStart: 1 })),
    drained: [],
  };
  const scheduler = new BacklogScheduler(makeDeps(state, queue), { pollMs: 3_600_000 });
  scheduler.start();
  try {
    // Two ticks with concurrency 1: page order must be preserved — the
    // first two claims drain, one per tick, in claim order.
    for (let tick = 1; tick <= 2; tick += 1) {
      await scheduler.tickForTest();
      await scheduler.settleForTest();
    }
    const drainedKeys = state.drained.map((entry) => entry.key);
    assert.deepEqual(drainedKeys.slice(0, 2), [claimKeys[0], claimKeys[1]], "page-order fairness: claims 1 then 2 drain before claim 17");
    for (let tick = 3; tick <= 20; tick += 1) {
      await scheduler.tickForTest();
      await scheduler.settleForTest();
    }
    assert.equal(new Set(state.drained.map((entry) => entry.key)).size, 17, "every claim drains exactly once");
  } finally {
    await scheduler.stop();
  }
});

test("a single drain slot alternates disk-only work with a queue of capped sessions", async () => {
  const state: StubState = {
    counts: new Map(["a", "b", "c"].map((key) => [key, { turns: 4, retainedTurns: 0 }])),
    claimed: new Set(["spill-1", "spill-2"]),
    claimTurns: new Map([["spill-1", 3], ["spill-2", 2]]),
    claimedThisRun: new Set(), outcomes: [], drained: [],
  };
  const scheduler = new BacklogScheduler({
    ...makeDeps(state, new ExtractionQueueCoordinator(1)), maxTurnsPerSession: () => 4,
  }, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.deepEqual(state.drained.map(({ key }) => key), ["a", "spill-1", "b", "spill-2", "c"]);
  } finally {
    await scheduler.stop();
  }
});

test("a live session at its per-session turn cap drains ahead of an older claim backlog", async () => {
  const queue = new ExtractionQueueCoordinator(1);
  const claimKeys: string[] = [];
  for (let i = 1; i <= 17; i += 1) claimKeys.push("claim-" + String(i).padStart(2, "0"));
  const state: StubState = {
    counts: new Map([
      ["live-under-cap", { turns: 3, retainedTurns: 0 }],
      ["live-capped", { turns: 3, retainedTurns: 1 }],
    ]),
    claimed: new Set(claimKeys),
    claimTurns: new Map(claimKeys.map((key) => [key, 50])),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const deps: BacklogSchedulerDeps = { ...makeDeps(state, queue), maxTurnsPerSession: () => 4 };
  const scheduler = new BacklogScheduler(deps, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    // start() runs the first tick; a second tick runs once its drain settles.
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    const drainedKeys = state.drained.map((entry) => entry.key);
    assert.equal(drainedKeys[0], "live-capped", "the capped live session takes the only slot before the claim page");
    assert.equal(drainedKeys[1], claimKeys[0], "then the claim backlog drains in page order");
    assert.equal(drainedKeys[2], "live-under-cap", "a live session under its cap alternates with the claims");
  } finally {
    await scheduler.stop();
  }
});

/** One slot, and each drain takes a minute: the first page's backoffs (15 minutes at most) end before the page does. */
async function drainOrder(state: StubState, stuck: ReadonlySet<string>, drains: number): Promise<string[]> {
  const order: string[] = [];
  let nowMs = 0;
  const done = Promise.withResolvers<void>();
  const deps: BacklogSchedulerDeps = {
    ...makeDeps(state, new ExtractionQueueCoordinator(1)),
    drainKey: async (key) => {
      nowMs += 60_000;
      order.push(key);
      if (order.length >= drains) done.resolve();
      if (stuck.has(key)) {
        return emptyOutcome(key, { status: "deferred", turnsRemaining: 5, reason: "extraction_dead_letter" });
      }
      state.claimTurns.set(key, 0);
      return emptyOutcome(key);
    },
  };
  const scheduler = new BacklogScheduler(deps, { pollMs: 1, now: () => nowMs });
  // The poll timer is unref'd: this one keeps the process up, and bounds a scheduler that stops early.
  const bound = setTimeout(done.resolve, 5_000);
  scheduler.start();
  try {
    await done.promise;
  } finally {
    clearTimeout(bound);
    await scheduler.stop();
  }
  return order.slice(0, drains);
}

test("a page of claims that never finish does not starve the claims behind it", async () => {
  const claimKeys = Array.from({ length: 40 }, (_, index) => `claim-${String(index + 1).padStart(2, "0")}`);
  const state: StubState = {
    counts: new Map(),
    claimed: new Set(claimKeys),
    claimTurns: new Map(claimKeys.map((key) => [key, 5])),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const order = await drainOrder(state, new Set(claimKeys.slice(0, 16)), 40);
  assert.deepEqual([...new Set(order)].sort(), claimKeys, "every claim gets a turn in one round");
});

test("claims that never finish do not starve live sessions, and the largest live session goes first", async () => {
  const claimKeys = Array.from({ length: 16 }, (_, index) => `claim-${String(index + 1).padStart(2, "0")}`);
  const state: StubState = {
    counts: new Map([
      ["live-small", { turns: 2, retainedTurns: 0 }],
      ["live-large", { turns: 90, retainedTurns: 10 }],
    ]),
    claimed: new Set(claimKeys),
    claimTurns: new Map(claimKeys.map((key) => [key, 5])),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const order = await drainOrder(state, new Set(claimKeys), 4);
  assert.deepEqual(order, ["claim-01", "live-large", "claim-02", "live-small"]);
});

test("a live session that becomes pending while every slot is busy gets the next turn", async () => {
  const claimKeys = Array.from({ length: 16 }, (_, index) => `claim-${String(index + 1).padStart(2, "0")}`);
  const state: StubState = {
    counts: new Map(),
    claimed: new Set(claimKeys),
    claimTurns: new Map(claimKeys.map((key) => [key, 5])),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const order: string[] = [];
  const firstDrain = Promise.withResolvers<void>();
  const deps: BacklogSchedulerDeps = {
    ...makeDeps(state, new ExtractionQueueCoordinator(1)),
    drainKey: async (key) => {
      order.push(key);
      if (order.length === 1) await firstDrain.promise;
      return emptyOutcome(key, { status: "deferred", turnsRemaining: 5, reason: "extraction_dead_letter" });
    },
  };
  const scheduler = new BacklogScheduler(deps, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await scheduler.tickForTest();
    state.counts.set("live-new", { turns: 4, retainedTurns: 0 });
    await scheduler.tickForTest();
    firstDrain.resolve();
    await scheduler.settleForTest();
    assert.deepEqual(order.slice(0, 2), ["claim-01", "live-new"]);
  } finally {
    firstDrain.resolve();
    await scheduler.stop();
  }
});

test("a live refill that finishes during discovery cannot return as a stale claim", async () => {
  const state: StubState = {
    counts: new Map([["live", { turns: 1, retainedTurns: 0 }]]),
    claimed: new Set(["first"]), claimTurns: new Map([["first", 1]]), claimedThisRun: new Set(), outcomes: [], drained: [],
  };
  const deps = makeDeps(state, new ExtractionQueueCoordinator(1));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const drain = deps.drainKey;
  deps.drainKey = async (key, options) => {
    if (key === "first") {
      entered.resolve();
      await release.promise;
    }
    return drain(key, options);
  };
  const scheduler = new BacklogScheduler(deps, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await entered.promise;
    deps.claims.listPage = async () => {
      release.resolve();
      await scheduler.settleForTest();
      return { entries: [{ key: "live", turnCount: 1, leased: false, leaseExpired: true }] };
    };
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.deepEqual(state.drained.map(({ key }) => key), ["first", "live"]);
    assert.equal(scheduler.snapshot().counters.processed, 2);
  } finally {
    release.resolve();
    await scheduler.stop();
  }
});

test("claim listing failure leaves live work eligible and claimed mirrors count toward pressure", async () => {
  const state: StubState = {
    counts: new Map([0, 8, 9, 100, 1].map((turns) => [String(turns), { turns, retainedTurns: 0 }])),
    claimed: new Set(["8", "9"]), claimTurns: new Map(), claimedThisRun: new Set(), outcomes: [], drained: [],
  };
  const deps = makeDeps(state, new ExtractionQueueCoordinator(1));
  deps.maxSessions = () => 5;
  deps.claims.listPage = async () => { throw new Error("EIO: claims directory"); };
  const scheduler = new BacklogScheduler(deps, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.deepEqual(state.drained.map(({ key }) => key), ["1", "100"]);
  } finally {
    await scheduler.stop();
  }
});

test("entry pressure interleaves quick completions with FIFO even across busy refreshes", async () => {
  const state: StubState = {
    counts: new Map([300, 180, 2, 1, 4, 3].map((turns) => [`live-${turns}`, { turns, retainedTurns: 0 }])),
    claimed: new Set(), claimTurns: new Map(), claimedThisRun: new Set(), outcomes: [], drained: [],
  };
  const deps = makeDeps(state, new ExtractionQueueCoordinator(1));
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const order: string[] = [];
  const scheduler = new BacklogScheduler({
    ...deps,
    maxSessions: () => 6,
    drainKey: async (key) => {
      order.push(key);
      entered.resolve();
      await gate.promise;
      state.claimTurns.set(key, 0);
      return emptyOutcome(key);
    },
  }, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await entered.promise;
    // A busy poll must neither reset the FIFO turn nor promote a newcomer.
    state.counts = new Map([["new", { turns: 1, retainedTurns: 0 }], ...state.counts]);
    await scheduler.tickForTest();
    gate.resolve();
    await scheduler.settleForTest();
    assert.deepEqual(order, ["live-1", "live-300", "new", "live-180", "live-2", "live-4", "live-3"]);
    assert.equal(scheduler.snapshot().counters.processed, 7);
  } finally {
    gate.resolve();
    await scheduler.stop();
  }
});

test("a continuously occupied worker fetches the next claim page before a live refill", async () => {
  const state: StubState = {
    counts: new Map([["live-a", { turns: 2, retainedTurns: 0 }], ["live-b", { turns: 1, retainedTurns: 0 }]]),
    claimed: new Set(["claim-a", "claim-b"]), claimTurns: new Map(), claimedThisRun: new Set(), outcomes: [], drained: [],
  };
  const deps = makeDeps(state, new ExtractionQueueCoordinator(1));
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const order: string[] = [];
  deps.claims.listPage = async (after) => {
    const key = after === undefined ? "claim-a" : "claim-b";
    return { entries: [{ key, turnCount: 10, leased: false, leaseExpired: true }], nextCursor: key };
  };
  deps.drainKey = async (key) => {
    order.push(key);
    entered.resolve();
    await gate.promise;
    return emptyOutcome(key);
  };
  const scheduler = new BacklogScheduler(deps, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await entered.promise;
    await scheduler.tickForTest();
    gate.resolve();
    await scheduler.settleForTest();
    assert.deepEqual(order, ["claim-a", "live-a", "claim-b", "live-b"]);
  } finally {
    gate.resolve();
    await scheduler.stop();
  }
});

// ── Provider-breaker churn guard ────────────────────────────────────────────
//
// While the shared provider breaker is OPEN inside its cooldown, a full
// submission reads the claim, rebuilds the buffer/coordinator and re-renders
// chunks before the breaker fails the attempt fast — pure heap pressure per
// poll. The scheduler must skip submission entirely; when the window lapses,
// submissions resume and the breaker's own half-open probe keeps recovery
// automatic.

function breakerInstrumentedDeps(
  state: StubState,
  queue: ExtractionQueueCoordinator,
): BacklogSchedulerDeps & { claimReads(): number } {
  const deps = makeDeps(state, queue);
  const originalClaim = deps.claims.claimFromSessionFile;
  let claimReads = 0;
  deps.claims.claimFromSessionFile = async (key, lease) => {
    claimReads += 1;
    return originalClaim(key, lease);
  };
  return { ...deps, claimReads: () => claimReads };
}

test("an open provider breaker suppresses submission: no drain, no claim read", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const state: StubState = {
    counts: new Map([["live-open", { turns: 4, retainedTurns: 0 }]]),
    claimed: new Set(["pending-claim"]),
    claimTurns: new Map([["pending-claim", 7]]),
    claimedThisRun: new Set(),
    outcomes: [],
    drained: [],
  };
  const deps = breakerInstrumentedDeps(state, queue);
  const originalListPage = deps.claims.listPage;
  let listPageCalls = 0;
  deps.claims.listPage = async (...args) => {
    listPageCalls += 1;
    return originalListPage(...args);
  };
  const scheduler = new BacklogScheduler({
    ...deps,
    breakerSnapshot: () => ({
      state: "open",
      openUntilMs: Date.now() + 300_000,
      consecutiveFailures: 5,
      lastReason: "provider 400s",
    }),
  }, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    for (let tick = 1; tick <= 2; tick += 1) {
      await scheduler.tickForTest();
      await scheduler.settleForTest();
    }
    assert.equal(state.drained.length, 0, "no attempt is built while the breaker is open");
    assert.equal(deps.claimReads(), 0, "no claim is read while the breaker is open");
    assert.equal(listPageCalls, 0, "claim discovery I/O is skipped while the breaker is open");
    assert.equal(scheduler.snapshot().counters.claimed, 0);
  } finally {
    await scheduler.stop();
  }
});

test("a lapsed breaker window resumes submission and drains the backlog", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const state: StubState = {
    counts: new Map([["live-open", { turns: 4, retainedTurns: 0 }]]),
    claimed: new Set(["pending-claim"]),
    claimTurns: new Map([["pending-claim", 7]]),
    claimedThisRun: new Set(),
    outcomes: [
      emptyOutcome("pending-claim", { turnsAtStart: 7 }),
      emptyOutcome("live-open", { turnsAtStart: 4 }),
    ],
    drained: [],
  };
  const deps = breakerInstrumentedDeps(state, queue);
  // Window already lapsed: the next submission IS the half-open probe path.
  const scheduler = new BacklogScheduler({
    ...deps,
    breakerSnapshot: () => ({
      state: "open",
      openUntilMs: Date.now() - 1,
      consecutiveFailures: 5,
      lastReason: "provider 400s",
    }),
  }, { pollMs: 3_600_000 });
  scheduler.start();
  try {
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    await scheduler.tickForTest();
    await scheduler.settleForTest();
    assert.deepEqual(
      state.drained.map((entry) => entry.key).sort(),
      ["live-open", "pending-claim"],
      "a lapsed window lets submissions (the probe path) through"
    );
  } finally {
    await scheduler.stop();
  }
});
