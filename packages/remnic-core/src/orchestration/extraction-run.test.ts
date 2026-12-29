/**
 * Extraction retry/backoff + circuit-breaker tests (extraction hot-loop
 * hardening). Drives a real ExtractionRunCoordinator over tmpdir StorageManager
 * instances with a fake extraction engine so the retry gate, per-fingerprint
 * backoff, provider circuit breaker, recovery, class-specific caps, the
 * never-mark-processed invariant, force-flush bypass, config parity, backoff
 * math, cache coherence, and namespace isolation are all exercised end to end.
 */

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SmartBuffer } from "../buffer.js";
import { preemptedExtractionError } from "../abort-error.js";
import {
  ExtractionDeadlineError,
  ExtractionRunCoordinator,
  type ExtractionRunCoordinatorDeps,
  computeExtractionRetryNextEligibleMs,
  capExtractionRetryStateEntries,
  deriveTopicsFromExtraction,
} from "./extraction-run.js";
import { StorageManager } from "../storage.js";
import { parseConfig } from "../config.js";
import { ProviderCircuitBreaker } from "./provider-breaker.js";
import type { ExtractionEngine } from "../extraction.js";
import type { ThreadingManager } from "../threading.js";
import type { BufferTurn, ExtractionResult, ExtractionFailureClass, PluginConfig } from "../types.js";
import type { TierMigrationCycleSummary } from "../recall-state.js";
import { log } from "../logger.js";
import { getExtractionLlmHealth, resetExtractionLlmHealthForTests } from "../extraction-llm-health.js";

// ---------------------------------------------------------------------------
// Result factories
// ---------------------------------------------------------------------------

function failureResult(cls: ExtractionFailureClass): ExtractionResult {
  return {
    facts: [],
    profileUpdates: [],
    entities: [],
    questions: [],
    extractionFailure: `synthetic_${cls}`,
    extractionFailureClass: cls,
  };
}

function successResult(): ExtractionResult {
  return {
    facts: [{ content: "a durable fact", category: "fact", confidence: 0.9, tags: [] }],
    profileUpdates: [],
    entities: [],
    questions: [],
  };
}

function makeTurns(content: string): BufferTurn[] {
  return [
    {
      role: "user",
      content: `u:${content}`,
      timestamp: "2026-07-15T00:00:00Z",
      persistProcessedFingerprint: true,
    },
    {
      role: "assistant",
      content: `a:${content}`,
      timestamp: "2026-07-15T00:00:01Z",
      persistProcessedFingerprint: true,
    },
  ] as BufferTurn[];
}

const migrationSummary: TierMigrationCycleSummary = {
  trigger: "extraction",
  scanned: 0,
  migrated: 0,
  promoted: 0,
  demoted: 0,
  limit: 0,
  dryRun: false,
};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  baseDir: string;
  config: PluginConfig;
  buffer: SmartBuffer;
  storageForNs: (ns: string) => Promise<StorageManager>;
  setStorageForDelay: (delayMs: number) => void;
  newCoordinator: () => ExtractionRunCoordinator;
  engineCalls: () => number;
  setRespond: (fn: (turns: BufferTurn[]) => ExtractionResult | Promise<ExtractionResult>) => void;
  setPassiveCapture: (fn: () => void | Promise<void>) => void;
  setMemoryBox: (fn: () => void | Promise<void>) => void;
  setBufferClear: (fn: () => void | Promise<void>) => void;
  setPersist: (fn: () => void | Promise<void>) => void;
  setFingerprintRecorder: (
    fn: ExtractionRunCoordinatorDeps["recordProcessedExtractionFingerprint"],
  ) => void;
  recordedProcessedCount: () => number;
  makeDeps: () => ExtractionRunCoordinatorDeps;
  run: (
    coord: ExtractionRunCoordinator,
    content: string,
    opts?: { force?: boolean; failClosed?: boolean; writeNamespaceOverride?: string; dropFailedChunks?: boolean },
  ) => Promise<{ status: string; reason?: string; failureClass?: string; retainedBuffer?: boolean }>;
  cleanup: () => Promise<void>;
  passiveCapture: () => { principal?: string; namespace?: string } | null;
  setThreadingBlock: (blocked: boolean) => void;
  persistCalls: () => number;
}

async function makeHarness(overrides: Record<string, unknown> = {}): Promise<Harness> {
  StorageManager.clearAllStaticCaches();
  const baseDir = await mkdtemp(path.join(os.tmpdir(), "extraction-retry-"));
  const config = parseConfig({
    memoryDir: baseDir,
    qmdEnabled: false,
    ...overrides,
  });

  const storages = new Map<string, StorageManager>();
  let storageForDelayMs = 0;
  const storageForNs = async (ns: string): Promise<StorageManager> => {
    if (storageForDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, storageForDelayMs));
    }
    let s = storages.get(ns);
    if (!s) {
      s = new StorageManager(path.join(baseDir, `ns-${ns.replace(/[^a-z0-9]+/gi, "_")}`));
      await s.ensureDirectories();
      storages.set(ns, s);
    }
    return s;
  };

  const defaultStorage = await storageForNs("default");
  const buffer = new SmartBuffer(config, defaultStorage);
  await buffer.load();
  let engineCalls = 0;
  let respond: (turns: BufferTurn[]) => ExtractionResult | Promise<ExtractionResult> = () => successResult();
  let passiveCaptureHandler: () => void | Promise<void> = async () => {};
  let passiveCapture: { principal?: string; namespace?: string } | null = null;
  let persistHandler: () => void | Promise<void> = async () => {};
  let memoryBoxHandler: () => void | Promise<void> = async () => {};
  let recordedProcessedCount = 0;
  let fingerprintRecorder:
    ExtractionRunCoordinatorDeps["recordProcessedExtractionFingerprint"] =
      async () => {};

  let threadingBlocked = false;
  let persistCalls = 0;
  const makeDeps = (): ExtractionRunCoordinatorDeps => ({
    config,
    getBuffer: () => buffer,
    getExtraction: () => ({
      extract: async (turns: Parameters<ExtractionEngine["extract"]>[0]): Promise<ExtractionResult> => {
        engineCalls += 1;
        return respond(turns as BufferTurn[]);
      },
    }),
    getStorageRouter: () => ({
      storageFor: async (ns: string) => storageForNs(ns),
    }),
    getThreading: () => ({
      processTurn: async (..._args: Parameters<ThreadingManager["processTurn"]>) => {
        if (threadingBlocked) await new Promise<void>(() => {});
        return "thread-1";
      },
      updateThreadTitle: async (..._args: Parameters<ThreadingManager["updateThreadTitle"]>) => {},
    }),
    persistExtraction: async () => {
      persistCalls += 1;
      await persistHandler();
      return { persistedIds: ["memory-1"], memoryPathById: new Map(), deferredCount: 0, pendingReviewIds: [] };
    },
    maybeCapturePassiveCorrections: async (_turns, options) => {
      await passiveCaptureHandler();
      passiveCapture = { principal: options.principal, namespace: options.namespace };
    },
    resolveSelfNamespace: () => "default",
    getCodingContextForSession: () => null,
    applyCodingNamespaceOverlay: () => "default",
    boxBuilderFor: () => ({
      onExtraction: async () => {
        await memoryBoxHandler();
      },
    }),
    appendPersistedThreadEpisodes: async () => {},
    maybeScheduleConsolidation: () => {},
    requestQmdMaintenance: () => {},
    runTierMigrationCycle: async () => migrationSummary,
    recordProcessedExtractionFingerprint: async (storage, fingerprint, meta) => {
      recordedProcessedCount += 1;
      await fingerprintRecorder(storage, fingerprint, meta);
    },
  });

  return {
    baseDir,
    config,
    buffer,
    storageForNs,
    setStorageForDelay: (delayMs) => {
      storageForDelayMs = delayMs;
    },
    setThreadingBlock: (blocked) => {
      threadingBlocked = blocked;
    },
    persistCalls: () => persistCalls,
    newCoordinator: () => new ExtractionRunCoordinator(makeDeps()),
    engineCalls: () => engineCalls,
    setRespond: (fn) => {
      respond = fn;
    },
    setPassiveCapture: (fn) => {
      passiveCaptureHandler = fn;
    },
    setMemoryBox: (fn) => {
      memoryBoxHandler = fn;
    },
    setBufferClear: (fn) => {
      buffer.clearAfterExtraction = async () => {
        await fn();
      };
    },
    setFingerprintRecorder: (fn) => {
      fingerprintRecorder = fn;
    },
    setPersist: (fn) => {
      persistHandler = fn;
    },
    recordedProcessedCount: () => recordedProcessedCount,
    makeDeps,
    passiveCapture: () => passiveCapture,
    run: async (coord, content, opts = {}) => {
      const result = await coord.runExtraction(makeTurns(content), {
        skipCharThreshold: true,
        skipUserTurnThreshold: true,
        clearBufferAfterExtraction: false,
        bufferKey: content,
        failOnExtractionFailure: opts.failClosed === true,
        forceExtractionAttempt: opts.force === true,
        writeNamespaceOverride: opts.writeNamespaceOverride,
        dropFailedChunks: opts.dropFailedChunks,
      });
      return { status: result.status, reason: result.reason, failureClass: result.failureClass, retainedBuffer: result.retainedBuffer };
    },
    cleanup: async () => {
      StorageManager.clearAllStaticCaches();
      await rm(baseDir, { recursive: true, force: true });
    },
  };
}

test("context-only extraction honors scoped principal and namespace overrides", async () => {
  const harness = await makeHarness();
  try {
    const coordinator = harness.newCoordinator();
    const result = await coordinator.runExtraction(
      [
        {
          role: "user",
          content: "Please use the blue dashboard.",
          timestamp: "2026-07-15T00:00:00Z",
          sessionKey: "opaque-session",
          extractionContextOnly: true,
        },
      ],
      {
        bufferKey: "opaque-session",
        clearBufferAfterExtraction: false,
        principalOverride: "alice",
        writeNamespaceOverride: "alice-project",
      },
    );

    assert.equal(result.reason, "empty_normalized_turns");
    assert.deepEqual(harness.passiveCapture(), {
      principal: "alice",
      namespace: "alice-project",
    });
  } finally {
    await harness.cleanup();
  }
});

test("a window of only aborted ASR turns is queued and cleared without a model call", async () => {
  const harness = await makeHarness();
  try {
    const bufferKey = "asr-session";
    for (const [second, tag] of [[1, { asrPartial: true }], [2, { asrInterrupted: true }]] as const) {
      await harness.buffer.addTurn(bufferKey, {
        role: "user",
        content: "so then the pricing tier we agreed",
        timestamp: `2026-12-22T10:00:0${second}.000Z`,
        sessionKey: bufferKey,
        ...tag,
      });
    }
    const window = harness.buffer.getTurns(bufferKey);
    assert.equal(window.length, 2);

    const coordinator = harness.newCoordinator();
    assert.equal(coordinator.shouldQueueExtraction(window, { bufferKey }), true);
    assert.equal(coordinator.shouldQueueExtraction(window, { bufferKey }), true, "no fingerprint was reserved");
    const result = await coordinator.runExtraction(window, { bufferKey });

    assert.equal(result.reason, "empty_normalized_turns");
    assert.equal(harness.engineCalls(), 0);
    assert.deepEqual(harness.buffer.getTurns(bufferKey), []);
  } finally {
    await harness.cleanup();
  }
});

test("context-only extraction bounds passive capture by its deadline", async () => {
  const harness = await makeHarness();
  try {
    harness.setPassiveCapture(() => new Promise<void>(() => {}));
    const coordinator = harness.newCoordinator();
    const startedAt = Date.now();
    await assert.rejects(
      coordinator.runExtraction(
        [
          {
            role: "user",
            content: "The correction capture must not clear this buffer after its deadline.",
            timestamp: "2026-07-15T00:00:00Z",
            sessionKey: "context-only-deadline",
            extractionContextOnly: true,
          },
        ],
        {
          bufferKey: "context-only-deadline",
          clearBufferAfterExtraction: false,
          deadlineMs: startedAt + 25,
        },
      ),
      (error: unknown) => {
        assert.ok(error instanceof ExtractionDeadlineError);
        assert.equal(error.stage, "during_passive_capture");
        return true;
      },
    );
    assert.ok(Date.now() - startedAt < 1_000, "passive capture must not outlive its deadline");
  } finally {
    await harness.cleanup();
  }
});

test("runExtraction aborts an in-flight provider when its deadline expires", async () => {
  const harness = await makeHarness();
  try {
    const coordinator = harness.newCoordinator();
    harness.setRespond(() => new Promise<ExtractionResult>(() => {}));
    await assert.rejects(
      coordinator.runExtraction(makeTurns("deadline"), {
        skipCharThreshold: true,
        skipUserTurnThreshold: true,
        clearBufferAfterExtraction: false,
        bufferKey: "deadline",
        deadlineMs: Date.now() + 40,
      }),
      (error: unknown) => error instanceof ExtractionDeadlineError && error.stage === "during_extract",
    );
  } finally {
    await harness.cleanup();
  }
});

test("runExtraction bounds storage preparation by its deadline", async () => {
  const scenarios = [
    {
      name: "storageFor",
      stage: "during_storage",
      configure: (harness: Harness) => harness.setStorageForDelay(100),
    },
    {
      name: "loadMeta",
      stage: "during_load_meta",
      configure: async (harness: Harness) => {
        const storage = await harness.storageForNs("default");
        const loadMeta = storage.loadMeta.bind(storage);
        storage.loadMeta = async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return loadMeta();
        };
      },
    },
  ] as const;

  for (const scenario of scenarios) {
    const harness = await makeHarness();
    try {
      await scenario.configure(harness);
      await assert.rejects(
        harness.newCoordinator().runExtraction(makeTurns(`deadline-${scenario.name}`), {
          skipCharThreshold: true,
          skipUserTurnThreshold: true,
          clearBufferAfterExtraction: false,
          bufferKey: `deadline-${scenario.name}`,
          deadlineMs: Date.now() + 40,
        }),
        (error: unknown) => error instanceof ExtractionDeadlineError && error.stage === scenario.stage,
      );
      assert.equal(harness.engineCalls(), 0, `${scenario.name} timeout must happen before provider extraction`);
    } finally {
      await harness.cleanup();
    }
  }
});

test("runExtraction does not wait past its deadline for post-persist memory boxes", async () => {
  const harness = await makeHarness({ memoryBoxesEnabled: true });
  try {
    harness.setMemoryBox(() => new Promise<void>(() => {}));
    const startedAt = Date.now();
    const result = await harness.newCoordinator().runExtraction(makeTurns("deadline-memory-box"), {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: false,
      bufferKey: "deadline-memory-box",
      deadlineMs: startedAt + 200,
    });
    assert.equal(result.status, "completed");
    assert.equal(harness.persistCalls(), 1, "durable persistence must complete before helper timeout");
    assert.ok(Date.now() - startedAt < 1_500, "post-persist helper must not hold the extraction indefinitely");
  } finally {
    await harness.cleanup();
  }
});

test("runExtraction force flush reports a late deadline after clearing committed turns", async () => {
  const harness = await makeHarness();
  try {
    harness.setPersist(() => new Promise<void>((resolve) => setTimeout(resolve, 150)));
    const deadlineMs = Date.now() + 50;
    await assert.rejects(
      harness.newCoordinator().runExtraction(makeTurns("late-persist-deadline"), {
        skipCharThreshold: true,
        skipUserTurnThreshold: true,
        clearBufferAfterExtraction: true,
        bufferKey: "late-persist-deadline",
        deadlineMs,
        failOnExtractionFailure: true,
      }),
      (error: unknown) => error instanceof ExtractionDeadlineError && error.stage === "during_buffer_clear",
    );
    assert.equal(harness.persistCalls(), 1, "the late deadline must follow durable persistence");
  } finally {
    await harness.cleanup();
  }
});

test("runExtraction does not list entity names on the local extraction path", async () => {
  const harness = await makeHarness();
  try {
    const storage = await harness.storageForNs("default");
    let listCalls = 0;
    storage.listEntityNames = async () => {
      listCalls += 1;
      return new Promise<string[]>(() => {});
    };
    harness.setRespond(() => successResult());
    const result = await harness.newCoordinator().runExtraction(makeTurns("lazy-entities"), {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: false,
      bufferKey: "lazy-entities",
    });
    assert.equal(listCalls, 0, "local-path extraction must not list the entity store");
    assert.equal(result.status, "completed");
  } finally {
    await harness.cleanup();
  }
});

test("runExtraction bounds threading pre-persist work by its deadline", async () => {
  const harness = await makeHarness({ threadingEnabled: true });
  try {
    harness.setRespond(() => successResult());
    harness.setThreadingBlock(true);
    await assert.rejects(
      harness.newCoordinator().runExtraction(makeTurns("deadline-threading"), {
        skipCharThreshold: true,
        skipUserTurnThreshold: true,
        clearBufferAfterExtraction: false,
        bufferKey: "deadline-threading",
        deadlineMs: Date.now() + 40,
      }),
      (error: unknown) => error instanceof ExtractionDeadlineError && error.stage === "during_threading",
    );
    assert.equal(harness.persistCalls(), 0, "deadline must prevent durable persistence");
  } finally {
    await harness.cleanup();
  }
  });

test("runExtraction clamps long deadline timers to the Node setTimeout limit", async () => {
  const harness = await makeHarness();
  const timerGlobal = globalThis as unknown as { setTimeout: typeof setTimeout };
  const realSetTimeout = timerGlobal.setTimeout;
  const armedDelays: number[] = [];
  timerGlobal.setTimeout = ((handler: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (typeof delay === "number") armedDelays.push(delay);
    return realSetTimeout(handler, 0, ...args);
  }) as typeof setTimeout;
  try {
    const coordinator = harness.newCoordinator();
    await coordinator.runExtraction(makeTurns("long-deadline"), {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: false,
      bufferKey: "long-deadline",
      deadlineMs: Date.now() + 2_147_483_647 + 60_000,
    });
  } finally {
    timerGlobal.setTimeout = realSetTimeout;
    await harness.cleanup();
  }
  assert.ok(armedDelays.includes(2_147_483_647), `expected a clamped deadline timer, got ${armedDelays.join(", ")}`);
});

// ---------------------------------------------------------------------------
// Backoff math (pure)
// ---------------------------------------------------------------------------

test("computeExtractionRetryNextEligibleMs: progresses through schedule and caps", () => {
  const sched = [1000, 5000, 30000];
  const cap = 60000;
  const noJitter = () => 0.5; // jitter factor = 1 exactly
  assert.equal(computeExtractionRetryNextEligibleMs(1, sched, cap, 0.2, 0, noJitter), 1000);
  assert.equal(computeExtractionRetryNextEligibleMs(2, sched, cap, 0.2, 0, noJitter), 5000);
  assert.equal(computeExtractionRetryNextEligibleMs(3, sched, cap, 0.2, 0, noJitter), 30000);
  // Past the schedule end → clamps to the last step, then to cap.
  assert.equal(computeExtractionRetryNextEligibleMs(9, sched, cap, 0.2, 0, noJitter), 30000);
  // A schedule value above the cap is clamped to the cap.
  assert.equal(computeExtractionRetryNextEligibleMs(1, [999999], cap, 0.2, 0, noJitter), cap);
});

test("computeExtractionRetryNextEligibleMs: jitter stays within +/- ratio", () => {
  const base = 10000;
  const ratio = 0.2;
  for (const r of [0, 0.25, 0.5, 0.75, 1]) {
    const value = computeExtractionRetryNextEligibleMs(1, [base], base * 100, ratio, 0, () => r);
    assert.ok(value >= base * (1 - ratio) - 1, `>= lower bound for rng=${r} (${value})`);
    assert.ok(value <= base * (1 + ratio) + 1, `<= upper bound for rng=${r} (${value})`);
  }
});

test("capExtractionRetryStateEntries: caps to newest and guards maxEntries<=0", () => {
  const entries = Array.from({ length: 10 }, (_, i) => ({
    fingerprint: `fp${i}`,
    firstFailedAt: `2026-07-15T00:00:0${i}.000Z`,
  }));
  const capped = capExtractionRetryStateEntries(entries, 3);
  assert.equal(capped.length, 3);
  assert.deepEqual(
    capped.map((e) => e.fingerprint),
    ["fp7", "fp8", "fp9"],
  );
  // maxEntries<=0 must return [] (not ALL entries via slice(-0)).
  assert.deepEqual(capExtractionRetryStateEntries(entries, 0), []);
  assert.deepEqual(capExtractionRetryStateEntries(entries, -5), []);
});
test("extraction helpers ignore malformed runtime values", () => {
  const malformed = {
    facts: [
      null,
      { tags: [42, "OK"], entityRef: 7, category: "project" },
      { tags: ["valid"], entityRef: "Entity" },
    ],
    entities: [null, 4, { name: "Tool" }],
  } as unknown as ExtractionResult;
  assert.deepEqual(deriveTopicsFromExtraction(malformed), ["ok", "project", "valid", "entity", "tool"]);
  assert.deepEqual(
    deriveTopicsFromExtraction(null as unknown as ExtractionResult),
    [],
  );
});

test("computeExtractionRetryNextEligibleMs rejects invalid numeric inputs", () => {
  assert.throws(
    () => computeExtractionRetryNextEligibleMs(Number.NaN, [1000], 5000, 0.2, 100),
    /attempts must be a finite integer/,
  );
  assert.throws(
    () => computeExtractionRetryNextEligibleMs(0, [1000], 5000, 0.2, 100),
    /attempts must be a finite integer/,
  );
  assert.throws(
    () => computeExtractionRetryNextEligibleMs(1.5, [1000], 5000, 0.2, 100),
    /attempts must be a finite integer/,
  );
  assert.throws(
    () => computeExtractionRetryNextEligibleMs(1, [1000], Number.POSITIVE_INFINITY, 0.2, 100),
    /maxBackoffMs must be a finite number/,
  );
  assert.throws(
    () => computeExtractionRetryNextEligibleMs(1, [1000], -1, 0.2, 100),
    /maxBackoffMs must be a finite number/,
  );
  assert.throws(
    () => computeExtractionRetryNextEligibleMs(1, [1000], 5000, Number.NaN, 100),
    /jitterRatio must be a finite number/,
  );
  assert.throws(
    () => computeExtractionRetryNextEligibleMs(1, [1000], 5000, 2, 100),
    /jitterRatio must be a finite number/,
  );
  assert.throws(
    () => computeExtractionRetryNextEligibleMs(1, [1000], 5000, 0.2, 100, () => Number.NaN),
    /rng\(\) must return a finite number/,
  );
  assert.throws(
    () => computeExtractionRetryNextEligibleMs(1, [1000], 5000, 0.2, 100, () => -0.1),
    /rng\(\) must return a finite number/,
  );
  assert.throws(
    () => computeExtractionRetryNextEligibleMs(1, [1000], 5000, 0.2, 100, () => 1.1),
    /rng\(\) must return a finite number/,
  );
});

test("capExtractionRetryStateEntries rejects non-finite and fractional caps", () => {
  const entries = [{ firstFailedAt: "2026-07-15T00:00:00.000Z" }];
  assert.deepEqual(capExtractionRetryStateEntries(entries, Number.NaN), []);
  assert.deepEqual(capExtractionRetryStateEntries(entries, Number.POSITIVE_INFINITY), []);
  assert.deepEqual(capExtractionRetryStateEntries(entries, 1.5), []);
});

// ---------------------------------------------------------------------------
// Backoff eligibility gate
// ---------------------------------------------------------------------------

test("backoff: a provider_retryable failure parks the same fingerprint; extract() not called again", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 100,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    const r1 = await h.run(coord, "topic-a");
    assert.equal(r1.status, "skipped");
    assert.equal(h.engineCalls(), 1, "first attempt calls extract()");

    const r2 = await h.run(coord, "topic-a");
    assert.equal(r2.reason, "extraction_backoff");
    assert.equal(h.engineCalls(), 1, "second attempt is suppressed by backoff");

    // A distinct fingerprint is unaffected by another fingerprint's backoff.
    const r3 = await h.run(coord, "topic-b");
    assert.equal(h.engineCalls(), 2, "distinct fingerprint still runs");
    assert.equal(r3.status, "skipped");
  } finally {
    await h.cleanup();
  }
});

test("backoff: rewriting nextEligibleAt to the past re-enables the fingerprint (restart-safe hydration)", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 100,
  });
  try {
    h.setRespond(() => failureResult("provider_retryable"));
    const coord = h.newCoordinator();
    await h.run(coord, "topic-a");
    assert.equal(h.engineCalls(), 1);

    // Simulate the backoff window elapsing by rewinding the persisted state,
    // then hydrate a FRESH coordinator (as a daemon restart would).
    const storage = await h.storageForNs("default");
    const meta = await storage.loadMeta();
    assert.equal(meta.extractionRetryState?.length, 1, "failure persisted to meta.json");
    meta.extractionRetryState = (meta.extractionRetryState ?? []).map((e) => ({
      ...e,
      nextEligibleAt: "2000-01-01T00:00:00.000Z",
    }));
    await storage.saveMeta(meta);

    h.setRespond(() => successResult());
    const coord2 = h.newCoordinator();
    const r = await h.run(coord2, "topic-a");
    assert.equal(h.engineCalls(), 2, "eligible-again fingerprint runs after restart hydration");
    assert.equal(r.status, "completed");
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Circuit breaker
// ---------------------------------------------------------------------------

test("circuit breaker: opens after threshold failures and suppresses distinct fingerprints", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 2,
    extractionBreakerCooldownMs: 3_600_000,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coord, "fp-1");
    await h.run(coord, "fp-2");
    assert.equal(h.engineCalls(), 2, "two distinct fingerprints failed, tripping the breaker");
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "open");

    // A THIRD distinct fingerprint is short-circuited without calling extract().
    const r = await h.run(coord, "fp-3");
    assert.equal(r.reason, "provider_circuit_open");
    assert.equal(h.engineCalls(), 2, "breaker-open suppresses distinct fingerprints too");
  } finally {
    await h.cleanup();
  }
});

test("circuit breaker: a forced flush still calls extract() while the breaker is open and records the failure", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 1,
    extractionBreakerCooldownMs: 3_600_000,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coord, "fp-1");
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "open");
    assert.equal(h.engineCalls(), 1);

    // Force-flush bypasses the gate (rule 18) but still records the failure.
    const r = await h.run(coord, "fp-2", { force: true });
    assert.equal(h.engineCalls(), 2, "forced attempt calls extract() despite open breaker");
    assert.equal(r.status, "skipped");
    const storage = await h.storageForNs("default");
    const meta = await storage.loadMeta();
    const fps = (meta.extractionRetryState ?? []).map((e) => e.fingerprint);
    assert.equal(fps.length, 2, "forced failure was recorded into retry state");
  } finally {
    await h.cleanup();
  }
});

test("circuit breaker: a forced local prefilter skip does not heal an open breaker", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 1,
    extractionBreakerCooldownMs: 3_600_000,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coord, "fp-1");
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "open");

    h.setRespond(() => ({
      ...emptySuccessResult(),
      extractionSkippedReason: "mechanical_telemetry",
    }));
    const result = await h.run(coord, "fp-2", { force: true });

    assert.equal(result.reason, "empty_extraction_result");
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "open");
    assert.equal(coord.getExtractionResilienceStatus().breaker.consecutiveFailures, 1);
  } finally {
    await h.cleanup();
  }
});

test("circuit breaker: auth_config failure opens the breaker immediately (no hot loop)", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 100, // far above one failure
    extractionBreakerAuthCooldownMs: 3_600_000,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("auth_config"));
    await h.run(coord, "fp-1");
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "open");

    const r = await h.run(coord, "fp-2");
    assert.equal(r.reason, "provider_circuit_open");
    assert.equal(h.engineCalls(), 1, "one auth_config failure suppresses subsequent extraction");
  } finally {
    await h.cleanup();
  }
});

test("recovery: half-open probe succeeds → breaker closes", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 1,
    extractionBreakerCooldownMs: 0, // cooldown already elapsed on the next call
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coord, "fp-1");
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "open");

    // Cooldown 0 → next call flips open→half_open and allows one probe.
    h.setRespond(() => successResult());
    const r = await h.run(coord, "fp-2");
    assert.equal(r.status, "completed", "half-open probe runs");
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "closed");
    assert.equal(coord.getExtractionResilienceStatus().breaker.consecutiveFailures, 0);
  } finally {
    await h.cleanup();
  }
});

test("recovery: a FAILED half-open probe re-opens the breaker (cursor review)", async () => {
  // An auth_config failure trips the breaker below the consecutive-failure
  // threshold. After the auth cooldown elapses (half_open), a transient probe
  // failure must re-open the breaker — not leave it stuck half_open where it
  // no longer suppresses anything.
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 100, // auth trips below threshold
    extractionBreakerAuthCooldownMs: 0, // half-open on the next call
    extractionBreakerCooldownMs: 3_600_000, // a re-open parks for a long time
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("auth_config"));
    await h.run(coord, "fp-a"); // auth failure → breaker opens immediately
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "open");

    // Auth cooldown 0 → this call flips open→half_open and probes; the probe
    // fails transiently → the breaker must re-open with the transient cooldown.
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coord, "fp-b");
    assert.equal(
      coord.getExtractionResilienceStatus().breaker.state,
      "open",
      "failed half-open probe re-opens the breaker",
    );

    // While re-opened, a third fingerprint is suppressed without calling extract().
    const calls = h.engineCalls();
    const r3 = await h.run(coord, "fp-c");
    assert.equal(r3.reason, "provider_circuit_open", "re-opened breaker suppresses");
    assert.equal(h.engineCalls(), calls, "no extract() call while re-opened");
  } finally {
    await h.cleanup();
  }
});

test("recovery: a successful extract clears the fingerprint's retry state so it proceeds again", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 100,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coord, "fp-1"); // fail → parked
    await h.run(coord, "fp-1"); // suppressed
    assert.equal(h.engineCalls(), 1);

    h.setRespond(() => successResult());
    await h.run(coord, "fp-1", { force: true }); // forced probe succeeds → clears state
    assert.equal(h.engineCalls(), 2);
    assert.equal(coord.getExtractionResilienceStatus().backoffFingerprintCount, 0, "retry state cleared on success");

    // Same fingerprint, non-forced, now proceeds because the entry cleared.
    await h.run(coord, "fp-1");
    assert.equal(h.engineCalls(), 3, "cleared fingerprint runs without the gate");
  } finally {
    await h.cleanup();
  }
});

test("recovery: a successful FORCED flush on a fresh coordinator clears a persisted backoff entry (cursor/codex review)", async () => {
  // A forced flush bypasses the retry gate and never hydrates the in-memory
  // mirror, so the success-heal path must still clear the persisted meta entry
  // — otherwise a stale backoff survives a successful forced flush and keeps
  // blocking normal extraction until the timer expires.
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 100,
  });
  try {
    const coordA = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coordA, "fp-heal"); // fail → parked, persisted to meta.json
    const storage = await h.storageForNs("default");
    let meta = await storage.loadMeta();
    assert.equal((meta.extractionRetryState ?? []).length, 1, "failure persisted");

    // Fresh coordinator (mirror empty, namespace not hydrated) — forced success.
    const coordB = h.newCoordinator();
    h.setRespond(() => successResult());
    await h.run(coordB, "fp-heal", { force: true });

    meta = await storage.loadMeta();
    assert.equal(
      (meta.extractionRetryState ?? []).length,
      0,
      "successful forced flush must clear the persisted backoff entry",
    );
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Class-specific caps
// ---------------------------------------------------------------------------

test("parse_empty: long-parks a fingerprint after extractionParseEmptyMaxAttempts", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionParseEmptyMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("parse_empty"));
    // Force each attempt so the gate does not suppress; drive past the cap.
    await h.run(coord, "fp-1", { force: true });
    await h.run(coord, "fp-1", { force: true });
    await h.run(coord, "fp-1", { force: true }); // attempt 3 > cap of 2 → long-park

    const storage = await h.storageForNs("default");
    const meta = await storage.loadMeta();
    const entry = (meta.extractionRetryState ?? [])[0];
    assert.ok(entry, "retry state entry exists");
    assert.equal(entry.attempts, 3);
    assert.equal(entry.lastFailureClass, "parse_empty");
    const parkMs = Date.parse(entry.nextEligibleAt) - Date.now();
    assert.ok(parkMs > 8_000_000, `long-parked to ~maxBackoff (got ${parkMs}ms)`);
    assert.equal(h.recordedProcessedCount(), 0, "parse_empty fingerprint is never marked processed");
  } finally {
    await h.cleanup();
  }
});

test("local_llm_parse_rejected: a forced retry stops at the attempt cap instead of spinning forever", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionParseEmptyMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("local_llm_parse_rejected"));

    // The first two attempts reach the engine; the cap is 2.
    await h.run(coord, "fp-1", { force: true });
    await h.run(coord, "fp-1", { force: true });
    assert.equal(h.engineCalls(), 2, "the first two attempts reach the engine");

    // Past the cap the fingerprint is dead-lettered: even a FORCED flush must
    // not reach the engine again. This is the production shape - the buffer
    // drain force-flushes every session on every pass, so an unbounded
    // local_llm_error retry re-observes the same turns forever.
    for (let i = 0; i < 5; i += 1) {
      const res = await h.run(coord, "fp-1", { force: true });
      assert.equal(res.status, "skipped", `attempt ${i + 3} is skipped, not retried`);
      assert.equal(res.reason, "extraction_dead_letter");
    }
    assert.equal(h.engineCalls(), 2, "no engine call past the cap - the retry loop is bounded");
    assert.equal(h.recordedProcessedCount(), 0, "a dead-lettered fingerprint is not marked processed");

    // The dead letter is durable: the attempt counter stopped growing.
    const storage = await h.storageForNs("default");
    const meta = await storage.loadMeta();
    const entry = (meta.extractionRetryState ?? [])[0];
    assert.ok(
      entry,
      `retry state entry exists (state=${JSON.stringify(meta.extractionRetryState)} keys=${JSON.stringify(Object.keys(meta))} resilience=${JSON.stringify(coord.getExtractionResilienceStatus())})`,
    );
    assert.equal(entry.attempts, 2, "attempts stop at the cap");
    assert.equal(entry.lastFailureClass, "local_llm_parse_rejected");
  } finally {
    await h.cleanup();
  }
});

test("local_llm_parse_rejected: the dead letter survives a restart so the loop cannot resume", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionParseEmptyMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    const first = h.newCoordinator();
    h.setRespond(() => failureResult("local_llm_parse_rejected"));
    await h.run(first, "fp-1", { force: true });
    await h.run(first, "fp-1", { force: true });
    assert.equal(h.engineCalls(), 2);

    // A fresh coordinator over the same memory dir hydrates the retry state
    // from meta.json: the dead letter must still hold after a restart.
    const second = h.newCoordinator();
    const res = await h.run(second, "fp-1", { force: true });
    assert.equal(res.status, "skipped");
    assert.equal(res.reason, "extraction_dead_letter");
    assert.equal(h.engineCalls(), 2, "a restarted coordinator does not retry the dead-lettered fingerprint");
  } finally {
    await h.cleanup();
  }
});

test("output_truncated: long-parks on the first failure — a retry at the same ceiling can never succeed", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionParseEmptyMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("output_truncated"));
    await h.run(coord, "fp-1", { force: true }); // attempt 1 → long-park immediately

    const storage = await h.storageForNs("default");
    const meta = await storage.loadMeta();
    const entry = (meta.extractionRetryState ?? [])[0];
    assert.ok(entry, "retry state entry exists");
    assert.equal(entry.attempts, 1);
    assert.equal(entry.lastFailureClass, "output_truncated");
    const parkMs = Date.parse(entry.nextEligibleAt) - Date.now();
    assert.ok(parkMs > 8_000_000, `long-parked to ~maxBackoff (got ${parkMs}ms)`);
    assert.equal(h.recordedProcessedCount(), 0, "output_truncated fingerprint is never marked processed");
  } finally {
    await h.cleanup();
  }
});

test("provider_permanent: dead-letters the fingerprint at extractionProviderPermanentMaxAttempts", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionProviderPermanentMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    // Record processed fingerprints into meta so the processed-skip path is exercised.
    h.setFingerprintRecorder(async (_storage, fingerprint, meta) => {
      if (meta === undefined) return; // the dead-letter path always passes a loaded meta
      meta.processedExtractionFingerprints = [
        ...(meta.processedExtractionFingerprints ?? []),
        { fingerprint, observedAt: new Date().toISOString() },
      ];
    });
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_permanent"));
    await h.run(coord, "fp-1", { force: true }); // attempt 1
    const deadLettered = await h.run(coord, "fp-1", { force: true }); // attempt 2 hits the cap → dead-letter
    assert.notEqual(
      deadLettered.retainedBuffer,
      true,
      "a consumed window is not reported as retained — the drain treats it as drained",
    );

    const storage = await h.storageForNs("default");
    const meta = await storage.loadMeta();
    assert.equal(
      h.recordedProcessedCount(),
      1,
      "permanent failure past its cap marks the fingerprint processed",
    );
    assert.ok(
      (meta.processedExtractionFingerprints ?? []).length > 0,
      "processed fingerprint persisted to meta",
    );
    assert.equal(
      (meta.extractionRetryState ?? []).length,
      0,
      "a dead-lettered fingerprint leaves no retry entry to resume",
    );
    // SAFETY: a missing dropped/ dir reads as an empty name list.
    const dropped = await readdir(path.join(h.baseDir, "ns-default", "state", "dropped")).catch(
      () => [] as string[],
    );
    assert.ok(dropped.length > 0, "dead-letter saved a dropped-chunk recovery copy");
    // With clearBufferAfterExtraction=false the window stays buffered for the
    // drain's own drop path to remove — termination comes from the processed
    // mark, which the next call observes.
    const calls = h.engineCalls();
    const skipped = await h.run(coord, "fp-1");
    assert.equal(skipped.reason, "processed_fingerprint");
    assert.equal(h.engineCalls(), calls, "a processed fingerprint never calls extract() again");
  } finally {
    await h.cleanup();
  }
});

test("provider_permanent: no-drop callers retain the window — no processed mark, no clear, no copy", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionProviderPermanentMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    h.setFingerprintRecorder(async (_storage, fingerprint, meta) => {
      if (meta === undefined) return;
      meta.processedExtractionFingerprints = [
        ...(meta.processedExtractionFingerprints ?? []),
        { fingerprint, observedAt: new Date().toISOString() },
      ];
    });
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_permanent"));
    const droppedDir = path.join(h.baseDir, "ns-default", "state", "dropped");

    // Claim-drain policy (dropFailedChunks:false): the cap must NOT dead-letter.
    await h.run(coord, "fp-nodrop", { force: true, dropFailedChunks: false });
    const retained = await h.run(coord, "fp-nodrop", { force: true, dropFailedChunks: false });
    assert.equal(retained.retainedBuffer, true, "no-drop run retains the failed window");
    assert.equal(h.recordedProcessedCount(), 0, "no-drop path never marks the fingerprint processed");
    const storage = await h.storageForNs("default");
    const meta = await storage.loadMeta();
    assert.ok(
      (meta.extractionRetryState ?? []).length > 0,
      "the parked retry entry survives — a retained window keeps retrying per policy",
    );
    // SAFETY: a missing dropped/ dir reads as an empty name list.
    assert.deepEqual(
      await readdir(droppedDir).catch(() => [] as string[]),
      [],
      "no drop happened, so no recovery copy is written",
    );

    // Fail-closed flush (failOnExtractionFailure): throws after recording; the
    // window must stay for the caller's replay, never dead-lettered.
    await assert.rejects(() => h.run(coord, "fp-closed", { force: true, failClosed: true }));
    await assert.rejects(() => h.run(coord, "fp-closed", { force: true, failClosed: true }));
    assert.equal(h.recordedProcessedCount(), 0, "fail-closed path never marks the fingerprint processed");
    // SAFETY: a missing dropped/ dir reads as an empty name list.
    assert.deepEqual(
      await readdir(droppedDir).catch(() => [] as string[]),
      [],
      "fail-closed path writes no recovery copy — the caller still owns the window",
    );
  } finally {
    await h.cleanup();
  }
});

test("provider_permanent: dead-letter recovery copy preserves the original cleared turns", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionProviderPermanentMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
    extractionMaxTurnChars: 20,
  });
  try {
    h.setFingerprintRecorder(async (_storage, fingerprint, meta) => {
      if (meta === undefined) return;
      meta.processedExtractionFingerprints = [
        ...(meta.processedExtractionFingerprints ?? []),
        { fingerprint, observedAt: new Date().toISOString() },
      ];
    });
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_permanent"));
    const tail = "x".repeat(200); // trimmed to 20 chars for extraction, but cleared in full
    // SAFETY: the literal turns satisfy BufferTurn's structural fields for this harness.
    const turns = [
      { role: "user", content: `u:fp-full-${tail}`, timestamp: "2026-07-15T00:00:00Z", persistProcessedFingerprint: true },
      { role: "assistant", content: `a:fp-full-${tail}`, timestamp: "2026-07-15T00:00:01Z", persistProcessedFingerprint: true },
      { role: "user", content: "context-only turn", timestamp: "2026-07-15T00:00:02Z", extractionContextOnly: true, persistProcessedFingerprint: true },
    ] as BufferTurn[];
    const runOpts = {
      skipCharThreshold: true, skipUserTurnThreshold: true, clearBufferAfterExtraction: false,
      bufferKey: "fp-full", failOnExtractionFailure: false, forceExtractionAttempt: true,
    };
    await coord.runExtraction(turns, runOpts);
    await coord.runExtraction(turns, runOpts); // attempt 2 hits the cap → dead-letter

    const droppedDir = path.join(h.baseDir, "ns-default", "state", "dropped");
    // SAFETY: a missing dropped/ dir reads as an empty name list.
    const dropped = await readdir(droppedDir).catch(() => [] as string[]);
    assert.equal(dropped.length, 1, "exactly one recovery copy was written");
    const payload = JSON.parse(await readFile(path.join(droppedDir, dropped[0]), "utf8"));
    assert.equal(payload.turns.length, 3, "recovery copy keeps every cleared turn — context-only included");
    assert.ok(
      payload.turns[0].content.endsWith(tail),
      "recovery copy keeps the untrimmed tail beyond extractionMaxTurnChars",
    );
    assert.ok(
      payload.turns.some((t: BufferTurn) => t.extractionContextOnly === true),
      "context-only turns are preserved in the recovery copy",
    );
  } finally {
    await h.cleanup();
  }
});

test("provider_permanent: transient attempts never consume the permanent-refusal allowance", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionProviderPermanentMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    h.setFingerprintRecorder(async (_storage, fingerprint, meta) => {
      if (meta === undefined) return;
      meta.processedExtractionFingerprints = [
        ...(meta.processedExtractionFingerprints ?? []),
        { fingerprint, observedAt: new Date().toISOString() },
      ];
    });
    const coord = h.newCoordinator();
    // Two transient failures first — total attempts reach the cap early, but
    // only provider_permanent failures may consume the dead-letter allowance.
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coord, "fp-mix", { force: true });
    await h.run(coord, "fp-mix", { force: true });
    h.setRespond(() => failureResult("provider_permanent"));
    await h.run(coord, "fp-mix", { force: true }); // total attempts 3 > cap 2, permanentAttempts 1
    assert.equal(h.recordedProcessedCount(), 0, "one permanent refusal never dead-letters at the cap");
    const storage = await h.storageForNs("default");
    const meta = await storage.loadMeta();
    assert.equal(
      (meta.extractionRetryState ?? [])[0]?.permanentAttempts,
      1,
      "the persisted entry counts permanent refusals separately",
    );
    await h.run(coord, "fp-mix", { force: true }); // permanentAttempts 2 hits the cap → dead-letter
    assert.equal(h.recordedProcessedCount(), 1, "the second permanent refusal dead-letters");
  } finally {
    await h.cleanup();
  }
});

test("provider_permanent: the cap-reaching failure long-parks when the recovery copy cannot be written", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionProviderPermanentMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_permanent"));
    const storage = await h.storageForNs("default");
    storage.saveDroppedExtractionChunk = async () => {
      throw new Error("disk full");
    };
    await h.run(coord, "fp-nocopy", { force: true });
    await h.run(coord, "fp-nocopy", { force: true }); // permanentAttempts 2 = cap: long-park even though the copy failed
    const meta = await storage.loadMeta();
    const entry = (meta.extractionRetryState ?? [])[0];
    assert.ok(entry, "the retry entry survives a failed recovery copy");
    const delta = Date.parse(entry.nextEligibleAt) - Date.now();
    assert.ok(
      delta > 8_000_000,
      `cap-reaching failure long-parks (~maxBackoff), got ${Math.round(delta / 1000)}s`,
    );
    const calls = h.engineCalls();
    await h.run(coord, "fp-nocopy");
    assert.equal(h.engineCalls(), calls, "the parked window suppresses provider calls");
  } finally {
    await h.cleanup();
  }
});

test("provider_permanent: a failed processed-mark save keeps the retry cap in memory", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionProviderPermanentMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_permanent"));
    const storage = await h.storageForNs("default");
    const realUpdateMeta = storage.updateMeta.bind(storage);
    let updateCalls = 0;
    // The third meta write is the dead-letter mark: run the mutator, then fail
    // the save — the mirror entry must survive so the cap still applies.
    storage.updateMeta = async (mutate) => {
      updateCalls += 1;
      if (updateCalls === 3) {
        await mutate(await storage.loadMeta());
        throw new Error("disk full");
      }
      return realUpdateMeta(mutate);
    };
    await h.run(coord, "fp-save", { force: true });
    await h.run(coord, "fp-save", { force: true }); // cap → dead-letter; mark save fails
    const calls = h.engineCalls();
    await h.run(coord, "fp-save");
    assert.equal(
      h.engineCalls(),
      calls,
      "the cap survives a failed mark save — the attempt count does not restart at zero",
    );
  } finally {
    await h.cleanup();
  }
});

test("provider_permanent: a dead-lettered split chunk drops its buffered parent turn", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionProviderPermanentMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_permanent"));
    // SAFETY: the literal turns satisfy BufferTurn's structural fields for this harness.
    const parent = {
      role: "user", content: `parent-full-content-${"p".repeat(300)}`,
      timestamp: "2026-07-15T00:00:00Z", persistProcessedFingerprint: true,
    } as BufferTurn;
    // SAFETY: the literal slice turn satisfies BufferTurn's structural fields for this harness.
    const slice = {
      role: "user", content: "parent-full-content-ppppp",
      timestamp: "2026-07-15T00:00:00Z",
      extractionPartOf: { part: 1, of: 1 }, persistProcessedFingerprint: true,
    } as BufferTurn;
    const partParents = new Map<BufferTurn, BufferTurn>([[slice, parent]]);
    const clearedSets: BufferTurn[][] = [];
    h.buffer.clearAfterExtraction = async (_key, ts) => {
      clearedSets.push([...(ts ?? [])]);
    };
    const runOpts = {
      skipCharThreshold: true, skipUserTurnThreshold: true, clearBufferAfterExtraction: true,
      bufferKey: "fp-split", forceExtractionAttempt: true, partParents,
    };
    await coord.runExtraction([slice], runOpts);
    await coord.runExtraction([slice], runOpts); // permanentAttempts 2 → dead-letter
    const lastClear = clearedSets.at(-1);
    assert.equal(lastClear?.length, 1, "the dead-letter clears exactly one buffered turn");
    assert.equal(
      lastClear?.[0],
      parent,
      "the drop set is the buffered parent — slice copies match nothing and would strand it",
    );
    const droppedDir = path.join(h.baseDir, "ns-default", "state", "dropped");
    // SAFETY: a missing dropped/ dir reads as an empty name list.
    const dropped = await readdir(droppedDir).catch(() => [] as string[]);
    assert.equal(dropped.length, 1, "one recovery copy written for the dead-lettered parent");
    const payload = JSON.parse(await readFile(path.join(droppedDir, dropped[0]), "utf8"));
    assert.equal(
      payload.turns[0]?.content,
      parent.content,
      "the recovery copy holds the parent's full content, not the slice",
    );
  } finally {
    await h.cleanup();
  }
});

test("provider_permanent: dead-letter clears pass dropRetainedTurns so deferred copies die with the window", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionProviderPermanentMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_permanent"));
    const clearOpts: Array<{ dropRetainedTurns?: boolean } | undefined> = [];
    h.buffer.clearAfterExtraction = async (_key, _ts, opts) => {
      clearOpts.push(opts);
    };
    const runOpts = {
      skipCharThreshold: true, skipUserTurnThreshold: true, clearBufferAfterExtraction: true,
      bufferKey: "fp-retained", forceExtractionAttempt: true,
    };
    // SAFETY: the literal turn satisfies BufferTurn's structural fields for this harness.
    const turn = { role: "user", content: "x", timestamp: "2026-07-15T00:00:00Z" } as BufferTurn;
    await coord.runExtraction([turn], runOpts);
    await coord.runExtraction([turn], runOpts); // permanentAttempts 2 → dead-letter
    const last = clearOpts.at(-1);
    assert.ok(last !== undefined, "the dead-letter ran a buffer clear");
    assert.equal(last.dropRetainedTurns, true, "the dead-letter also drops retained (judge-deferred) turns");
  } finally {
    await h.cleanup();
  }
});

test("provider_permanent: a failed processed-mark keeps the window parked — no clear, still retained", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [1000],
    extractionRetryMaxBackoffMs: 9_000_000,
    extractionProviderPermanentMaxAttempts: 2,
    extractionBreakerFailureThreshold: 100,
    extractionRetryJitterRatio: 0,
  });
  try {
    h.setFingerprintRecorder(() => {
      throw new Error("meta save failed");
    });
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_permanent"));
    const clearSets: BufferTurn[][] = [];
    h.buffer.clearAfterExtraction = async (_key, ts) => {
      clearSets.push([...(ts ?? [])]);
    };
    await h.run(coord, "fp-unsaved", { force: true }); // attempt 1
    const res = await h.run(coord, "fp-unsaved", { force: true }); // attempt 2 → copy saved, meta mark fails
    assert.equal(res.retainedBuffer, true, "an unsaved processed mark keeps the window parked for a later pass");
    assert.equal(clearSets.length, 0, "no buffer clear without a durable processed mark");
    assert.equal(h.recordedProcessedCount(), 1, "the dead-letter attempted the processed mark");
    const meta = await (await h.storageForNs("default")).loadMeta();
    assert.equal(
      (meta.processedExtractionFingerprints ?? []).length,
      0,
      "the failed mark left nothing persisted in meta",
    );
    // The recovery copy still landed — the next dead-letter pass rewrites it.
    // SAFETY: a missing dropped/ dir reads as an empty name list.
    const dropped = await readdir(path.join(h.baseDir, "ns-default", "state", "dropped")).catch(
      () => [] as string[],
    );
    assert.equal(dropped.length, 1, "recovery copy saved even though the processed mark failed");
  } finally {
    await h.cleanup();
  }
});

test("invariant: a failing extraction never records a processed fingerprint", async () => {
  const h = await makeHarness({ extractionBreakerFailureThreshold: 100 });
  try {
    const coord = h.newCoordinator();
    for (const cls of ["provider_retryable", "parse_empty", "output_truncated", "auth_config", "provider_permanent"] as const) {
      h.setRespond(() => failureResult(cls));
      await h.run(coord, `fp-${cls}`, { force: true });
    }
    assert.equal(h.recordedProcessedCount(), 0, "no processed fingerprint recorded across all failure classes");
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Config parity: extractionRetryEnabled=false restores pre-change behavior
// ---------------------------------------------------------------------------

test("extractionRetryEnabled=false: extractor is called on every observe with no gate", async () => {
  const h = await makeHarness({
    extractionRetryEnabled: false,
    extractionBreakerFailureThreshold: 1,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coord, "fp-1");
    await h.run(coord, "fp-1");
    await h.run(coord, "fp-1");
    assert.equal(h.engineCalls(), 3, "no backoff/breaker gate when the feature is disabled");
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "closed");
    const storage = await h.storageForNs("default");
    const meta = await storage.loadMeta();
    assert.equal((meta.extractionRetryState ?? []).length, 0, "no retry state persisted when disabled");
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Cache coherence across instances
// ---------------------------------------------------------------------------

test("cache coherence: a failure recorded by one coordinator gates a second over the same meta", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 100,
  });
  try {
    const coordA = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coordA, "shared-fp");
    assert.equal(h.engineCalls(), 1);

    // A second coordinator over the same memory dir hydrates from meta.json and
    // honors the persisted backoff without calling extract().
    const coordB = h.newCoordinator();
    const r = await h.run(coordB, "shared-fp");
    assert.equal(r.reason, "extraction_backoff");
    assert.equal(h.engineCalls(), 1, "coordinator B honors coordinator A's persisted failure");
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Namespace isolation vs. provider-global breaker
// ---------------------------------------------------------------------------

test("namespace isolation: per-fingerprint backoff is namespace-scoped; breaker is provider-global", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 100, // keep the breaker closed for the per-fp assertion
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    // Same fingerprint content, routed to namespace A → parked in A only.
    await h.run(coord, "same-content", { writeNamespaceOverride: "nsA" });
    assert.equal(h.engineCalls(), 1);
    const rA = await h.run(coord, "same-content", { writeNamespaceOverride: "nsA" });
    assert.equal(rA.reason, "extraction_backoff", "namespace A fingerprint is parked");
    assert.equal(h.engineCalls(), 1);

    // The identical content routed to namespace B is NOT gated by A's backoff.
    const rB = await h.run(coord, "same-content", { writeNamespaceOverride: "nsB" });
    assert.equal(h.engineCalls(), 2, "namespace B is not gated by namespace A's per-fingerprint backoff");
    assert.equal(rB.status, "skipped");

    // Meta isolation: each namespace persists only its own retry state.
    const metaA = await (await h.storageForNs("nsA")).loadMeta();
    const metaB = await (await h.storageForNs("nsB")).loadMeta();
    assert.equal((metaA.extractionRetryState ?? []).length, 1);
    assert.equal((metaB.extractionRetryState ?? []).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("namespace isolation: the provider breaker suppresses extraction across namespaces", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 1,
    extractionBreakerCooldownMs: 3_600_000,
  });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coord, "fp-a", { writeNamespaceOverride: "nsA" });
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "open");

    // A different namespace is still suppressed — the breaker is provider-global.
    const r = await h.run(coord, "fp-b", { writeNamespaceOverride: "nsB" });
    assert.equal(r.reason, "provider_circuit_open");
    assert.equal(h.engineCalls(), 1, "provider-global breaker suppresses namespace B too");
  } finally {
    await h.cleanup();
  }
});


// ---------------------------------------------------------------------------
// Extraction liveness watermark (#2223): a successfully parsed extraction must
// advance lastExtractionAt even when it emits no durable objects. Normal live
// turns do not set persistProcessedFingerprint, which is the gap case.
// ---------------------------------------------------------------------------

function emptySuccessResult(): ExtractionResult {
  return { facts: [], profileUpdates: [], entities: [], questions: [] };
}

// Normal live turns (TurnIngestionCoordinator.processTurn path) do NOT set
// persistProcessedFingerprint — the case the pre-#2223 watermark stamp skipped.
function liveTurns(content: string): BufferTurn[] {
  return [
    { role: "user", content: `u:${content}`, timestamp: "2026-07-15T00:00:00Z" },
    { role: "assistant", content: `a:${content}`, timestamp: "2026-07-15T00:00:01Z" },
  ] as BufferTurn[];
}

test("extraction liveness (#2223): a normal live empty success advances lastExtractionAt without persisting memories", async () => {
  const h = await makeHarness();
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => emptySuccessResult());
    const storage = await h.storageForNs("default");
    const before = await storage.loadMeta();
    const baselineCount = before.extractionCount;

    const result = await coord.runExtraction(liveTurns("nothing-durable-here"), {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: true,
      bufferKey: "nothing-durable-here",
    });

    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "empty_extraction_result");
    assert.equal(h.persistCalls(), 0, "no durable memories persisted for an empty result");

    const after = await storage.loadMeta();
    assert.equal(after.extractionCount, baselineCount + 1, "empty success increments extractionCount");
    assert.ok(after.lastExtractionAt, "empty success stamps lastExtractionAt");
    assert.equal(h.recordedProcessedCount(), 0, "normal live turns never record a processed fingerprint");
  } finally {
    await h.cleanup();
  }
});

test("extraction liveness (#2227): prefilter skips do not advance the watermark", async () => {
  for (const extractionSkippedReason of [
    "conversation_only_non_memory",
    "mechanical_telemetry",
  ] as const) {
    const h = await makeHarness();
    try {
      h.setRespond(() => ({ ...emptySuccessResult(), extractionSkippedReason }));
      const storage = await h.storageForNs("default");
      const before = await storage.loadMeta();

      const result = await h.newCoordinator().runExtraction(liveTurns(extractionSkippedReason), {
        skipCharThreshold: true,
        skipUserTurnThreshold: true,
        clearBufferAfterExtraction: true,
        bufferKey: extractionSkippedReason,
      });

      assert.equal(result.reason, "empty_extraction_result");
      const after = await storage.loadMeta();
      assert.equal(after.extractionCount, before.extractionCount);
      assert.equal(after.lastExtractionAt, before.lastExtractionAt);
    } finally {
      await h.cleanup();
    }
  }
});

test("extraction liveness (#2227): passive-correction failure prevents a live empty-success stamp", async () => {
  const h = await makeHarness();
  try {
    h.setRespond(() => emptySuccessResult());
    h.setPassiveCapture(() => {
      throw new Error("passive capture failed");
    });
    const storage = await h.storageForNs("default");
    const before = await storage.loadMeta();

    await assert.rejects(
      h.newCoordinator().runExtraction(liveTurns("passive-capture-failure"), {
        skipCharThreshold: true,
        skipUserTurnThreshold: true,
        clearBufferAfterExtraction: true,
        bufferKey: "passive-capture-failure",
      }),
      /passive capture failed/,
    );

    const after = await storage.loadMeta();
    assert.equal(after.extractionCount, before.extractionCount);
    assert.equal(after.lastExtractionAt, before.lastExtractionAt);
  } finally {
    await h.cleanup();
  }
});

test("extraction liveness (#2227): buffer-clear failure prevents a live empty-success stamp", async () => {
  const h = await makeHarness();
  try {
    h.setRespond(() => emptySuccessResult());
    h.setBufferClear(() => {
      throw new Error("buffer clear failed");
    });
    const storage = await h.storageForNs("default");
    const before = await storage.loadMeta();

    await assert.rejects(
      h.newCoordinator().runExtraction(liveTurns("buffer-clear-failure"), {
        skipCharThreshold: true,
        skipUserTurnThreshold: true,
        clearBufferAfterExtraction: true,
        bufferKey: "buffer-clear-failure",
      }),
      /buffer clear failed/,
    );

    const after = await storage.loadMeta();
    assert.equal(after.extractionCount, before.extractionCount);
    assert.equal(after.lastExtractionAt, before.lastExtractionAt);
  } finally {
    await h.cleanup();
  }
});

test("extraction liveness (#2227): a fingerprinted prefilter skip persists dedupe state without stamping liveness", async () => {
  const h = await makeHarness();
  try {
    h.setRespond(() => ({
      ...emptySuccessResult(),
      extractionSkippedReason: "mechanical_telemetry",
    }));
    h.setFingerprintRecorder(async (_storage, fingerprint, meta) => {
      assert.ok(meta, "empty-success commit supplies preloaded metadata");
      meta.processedExtractionFingerprints = [
        ...(meta.processedExtractionFingerprints ?? []),
        { fingerprint, observedAt: new Date().toISOString() },
      ];
    });
    const storage = await h.storageForNs("default");
    const before = await storage.loadMeta();
    const baselineFingerprintCount =
      before.processedExtractionFingerprints?.length ?? 0;

    const result = await h.newCoordinator().runExtraction(
      makeTurns("fingerprinted-prefilter"),
      {
        skipCharThreshold: true,
        skipUserTurnThreshold: true,
        clearBufferAfterExtraction: true,
        bufferKey: "fingerprinted-prefilter",
      },
    );

    assert.equal(result.reason, "empty_extraction_result");
    const after = await storage.loadMeta();
    assert.equal(after.extractionCount, before.extractionCount);
    assert.equal(after.lastExtractionAt, before.lastExtractionAt);
    assert.equal(
      after.processedExtractionFingerprints?.length,
      baselineFingerprintCount + 1,
    );
    assert.equal(h.recordedProcessedCount(), 1);
  } finally {
    await h.cleanup();
  }
});

test("extraction liveness (#2223): a fingerprinted empty success advances the watermark once and records the fingerprint once", async () => {
  const h = await makeHarness();
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => emptySuccessResult());
    const storage = await h.storageForNs("default");
    const before = await storage.loadMeta();
    const baselineCount = before.extractionCount;

    const result = await coord.runExtraction(makeTurns("fingerprinted-empty"), {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: false,
      bufferKey: "fingerprinted-empty",
    });

    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "empty_extraction_result");
    assert.equal(h.persistCalls(), 0);

    const after = await storage.loadMeta();
    assert.equal(after.extractionCount, baselineCount + 1, "fingerprinted empty success increments extractionCount exactly once");
    assert.ok(after.lastExtractionAt, "fingerprinted empty success stamps lastExtractionAt");
    assert.equal(h.recordedProcessedCount(), 1, "processed fingerprint recorded exactly once");
  } finally {
    await h.cleanup();
  }
});

test("extraction liveness (#2223): a non-empty success advances lastExtractionAt", async () => {
  const h = await makeHarness();
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => successResult());
    const storage = await h.storageForNs("default");
    const before = await storage.loadMeta();
    const baselineCount = before.extractionCount;

    const result = await coord.runExtraction(makeTurns("durable-fact"), {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: false,
      bufferKey: "durable-fact",
    });

    assert.equal(result.status, "completed");
    assert.ok(h.persistCalls() >= 1);

    const after = await storage.loadMeta();
    assert.equal(after.extractionCount, baselineCount + 1, "non-empty success increments extractionCount");
    assert.ok(after.lastExtractionAt, "non-empty success stamps lastExtractionAt");
  } finally {
    await h.cleanup();
  }
});

test("extraction liveness (#2223): a provider failure does not advance lastExtractionAt", async () => {
  const h = await makeHarness({ extractionBreakerFailureThreshold: 100 });
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    const storage = await h.storageForNs("default");
    const before = await storage.loadMeta();
    const baselineWatermark = before.lastExtractionAt;
    const baselineCount = before.extractionCount;

    const result = await coord.runExtraction(makeTurns("failing-extraction"), {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: false,
      bufferKey: "failing-extraction",
    });

    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "empty_extraction_result");

    const after = await storage.loadMeta();
    assert.equal(after.lastExtractionAt, baselineWatermark, "failure must not stamp lastExtractionAt");
    assert.equal(after.extractionCount, baselineCount, "failure must not increment extractionCount");
  } finally {
    await h.cleanup();
  }
});

test("#3140: a failed flush records the LLM health failure and emits one deduplicated ERROR", async () => {
  const h = await makeHarness();
  resetExtractionLlmHealthForTests();
  const errors: string[] = [];
  const originalError = log.error;
  log.error = (message: unknown) => {
    errors.push(String(message));
  };
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));

    await h.run(coord, "failed-flush-one");
    const first = getExtractionLlmHealth();
    assert.equal(first.llmReachable, false);
    assert.equal(first.lastFailureReason, "synthetic_provider_retryable");

    // A second failing flush updates the timestamp but must NOT emit a second
    // ERROR for the same reason inside the dedup window.
    await h.run(coord, "failed-flush-two");
    assert.equal(errors.length, 1, "one deduplicated ERROR per reason per window");
    assert.match(errors[0]!, /synthetic_provider_retryable/);
    assert.match(errors[0]!, /buffer retained for retry/);
  } finally {
    log.error = originalError;
    resetExtractionLlmHealthForTests();
    await h.cleanup();
  }
});

test("#3140: a successful flush heals the recorded LLM health", async () => {
  const h = await makeHarness();
  resetExtractionLlmHealthForTests();
  try {
    const coord = h.newCoordinator();
    h.setRespond(() => failureResult("provider_retryable"));
    await h.run(coord, "flush-that-fails");

    h.setRespond(() => successResult());
    await h.run(coord, "flush-that-succeeds");

    assert.deepEqual(getExtractionLlmHealth(), {
      llmReachable: true,
      lastFailureReason: null,
      lastFailureAt: null,
    });
  } finally {
    resetExtractionLlmHealthForTests();
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Wiring the trigger drain depends on (#3266): what a real run hands back, and what it asks of the buffer
// ---------------------------------------------------------------------------

test("a retained failure carries the extraction's failure class, so the drain can tell an outage from a bad chunk", async () => {
  for (const cls of ["provider_retryable", "auth_config", "parse_empty", "output_truncated"] as const) {
    const h = await makeHarness({ extractionRetryScheduleMs: [3_600_000], extractionBreakerFailureThreshold: 100 });
    try {
      h.setRespond(() => failureResult(cls));
      const result = await h.run(h.newCoordinator(), `class-${cls}`);
      assert.equal(result.retainedBuffer, true, `${cls}: the window is kept for a retry`);
      assert.equal(result.failureClass, cls, `${cls}: the class reaches the run result`);
    } finally {
      await h.cleanup();
    }
  }
});

test("a failure with no class defaults to provider_retryable on the run result, like the retry bookkeeping", async () => {
  const h = await makeHarness({ extractionRetryScheduleMs: [3_600_000], extractionBreakerFailureThreshold: 100 });
  try {
    h.setRespond(() => ({ ...failureResult("parse_empty"), extractionFailureClass: undefined }));
    const result = await h.run(h.newCoordinator(), "class-default");
    assert.equal(result.failureClass, "provider_retryable");
  } finally {
    await h.cleanup();
  }
});

test("a run without a failure reports no failure class", async () => {
  const h = await makeHarness();
  try {
    h.setRespond(() => ({ ...successResult(), facts: [] }));
    const result = await h.run(h.newCoordinator(), "class-none");
    assert.equal(result.failureClass, undefined);
  } finally {
    await h.cleanup();
  }
});

test("the retention window a chunk run is given reaches the buffer as the processed snapshot (#3266)", async () => {
  const h = await makeHarness();
  try {
    const seen: Array<readonly BufferTurn[] | undefined> = [];
    const original = h.buffer.retainDeferredTurns.bind(h.buffer);
    h.buffer.retainDeferredTurns = async (key, turns, max, processed) => {
      seen.push(processed);
      await original(key, turns, max, processed);
    };
    const chunk = makeTurns("chunk-turns");
    const window = [...makeTurns("earlier-turns"), ...chunk];
    h.setRespond(() => successResult());
    await h.newCoordinator().runExtraction(chunk, {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: true,
      bufferKey: "window",
      failOnExtractionFailure: false,
      forceExtractionAttempt: false,
      retentionWindow: window,
    });
    assert.equal(seen.length, 1, "the run asked the buffer to update its retention slot once");
    assert.deepEqual(seen[0], window, "with the window it was given, not just its own chunk");

    seen.length = 0;
    await h.newCoordinator().runExtraction(chunk, {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: true,
      bufferKey: "window",
      failOnExtractionFailure: false,
      forceExtractionAttempt: false,
    });
    assert.deepEqual(seen[0], chunk, "without a window the run keeps naming its own turns");
  } finally {
    await h.cleanup();
  }
});

test("isolated claim drains share the orchestrator's provider breaker (review round)", async () => {
  const harness = await makeHarness({
    extractionBreakerFailureThreshold: 1,
    extractionBreakerCooldownMs: 60_000,
  });
  try {
    // extractionRunCoordinatorForBuffer builds a fresh coordinator per claim
    // drain; the ORCHESTRATOR-wide breaker must be the one they all consult.
    const shared = new ProviderCircuitBreaker();
    const makeIsolated = () =>
      new ExtractionRunCoordinator({ ...harness.makeDeps(), providerBreaker: shared });
    harness.setRespond(() => ({
      facts: [],
      profileUpdates: [],
      entities: [],
      questions: [],
      extractionFailure: "provider down",
      extractionFailureClass: "provider_retryable",
    }));

    // The first failing attempt opens the SHARED breaker.
    const first = await harness.run(makeIsolated(), "breaker-share");
    assert.equal(first.reason, "empty_extraction_result");

    // A DIFFERENT isolated coordinator (a fresh claim drain) must observe the
    // opened breaker instead of re-calling the failing provider. Distinct
    // fingerprint, so only the breaker can suppress this attempt.
    const second = await harness.run(makeIsolated(), "breaker-share-2");
    assert.equal(
      second.reason,
      "provider_circuit_open",
      "a fresh isolated drain must honor the orchestrator-wide breaker instead of hammering the failing provider",
    );
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// #3227: optional durable outputs (identity reflection, entity relationships)
// ---------------------------------------------------------------------------

function optionalOnlyResult(extra: Partial<ExtractionResult>): ExtractionResult {
  return { ...emptySuccessResult(), ...extra };
}

async function runOptionalOnly(h: Harness, key: string) {
  return h.newCoordinator().runExtraction(makeTurns(key), {
    skipCharThreshold: true,
    skipUserTurnThreshold: true,
    clearBufferAfterExtraction: false,
    bufferKey: key,
  });
}

test("#3227: a reflection-only result reaches persistence while identity is enabled", async () => {
  const h = await makeHarness({ identityEnabled: true });
  try {
    h.setRespond(() => optionalOnlyResult({ identityReflection: "I should state uncertainty explicitly." }));
    const result = await runOptionalOnly(h, "reflection-only");
    assert.equal(result.status, "completed");
    assert.notEqual(result.reason, "empty_extraction_result");
    assert.equal(h.persistCalls(), 1, "the reflection must reach persistExtraction");
    assert.equal(result.durableOutputCount, 1);
  } finally {
    await h.cleanup();
  }
});

test("#3227: a relationship-only result reaches persistence while entity relationships are enabled", async () => {
  const h = await makeHarness({ entityRelationshipsEnabled: true });
  try {
    h.setRespond(() =>
      optionalOnlyResult({ relationships: [{ source: "Alpha", target: "Beta", label: "depends on" }] }),
    );
    const result = await runOptionalOnly(h, "relationship-only");
    assert.equal(result.status, "completed");
    assert.notEqual(result.reason, "empty_extraction_result");
    assert.equal(h.persistCalls(), 1, "the relationship must reach persistExtraction");
    assert.equal(result.durableOutputCount, 1);
  } finally {
    await h.cleanup();
  }
});

test("#3227: optional-only results keep empty semantics while their capability is off", async () => {
  const h = await makeHarness({ identityEnabled: false, entityRelationshipsEnabled: false });
  try {
    h.setRespond(() =>
      optionalOnlyResult({
        identityReflection: "I should state uncertainty explicitly.",
        relationships: [{ source: "Alpha", target: "Beta", label: "depends on" }],
      }),
    );
    const result = await runOptionalOnly(h, "optional-disabled");
    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "empty_extraction_result");
    assert.equal(h.persistCalls(), 0);
    assert.equal(h.recordedProcessedCount(), 1, "a disabled-only result is still an empty success");
  } finally {
    await h.cleanup();
  }
});

test("#3227: blank reflections, incomplete relationships and title-only metadata are not durable outputs", async () => {
  const h = await makeHarness({ identityEnabled: true, entityRelationshipsEnabled: true });
  try {
    h.setRespond(() =>
      optionalOnlyResult({
        identityReflection: "   ",
        relationships: [{ source: "Alpha", target: "", label: "depends on" }],
        episodeTitle: "A title alone",
      }),
    );
    const result = await runOptionalOnly(h, "optional-blank");
    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "empty_extraction_result");
    assert.equal(h.persistCalls(), 0);
  } finally {
    await h.cleanup();
  }
});

test("#3227: mixed results count four-array and optional outputs once", async () => {
  const h = await makeHarness({ identityEnabled: true, entityRelationshipsEnabled: true });
  try {
    h.setRespond(() => ({
      ...successResult(),
      identityReflection: "I should state uncertainty explicitly.",
      relationships: [{ source: "Alpha", target: "Beta", label: "depends on" }],
    }));
    const result = await runOptionalOnly(h, "mixed-outputs");
    assert.equal(result.status, "completed");
    assert.equal(h.persistCalls(), 1);
    assert.equal(result.durableOutputCount, 3);
  } finally {
    await h.cleanup();
  }
});

test("#3227: a fingerprinted reflection-only run records the fingerprint only after persistence", async () => {
  const h = await makeHarness({ identityEnabled: true });
  try {
    const order: string[] = [];
    h.setPersist(() => {
      order.push("persist");
    });
    h.setFingerprintRecorder(async () => {
      order.push("fingerprint");
    });
    h.setRespond(() => optionalOnlyResult({ identityReflection: "I should state uncertainty explicitly." }));
    const result = await runOptionalOnly(h, "reflection-fingerprint");
    assert.equal(result.status, "completed");
    assert.deepEqual(order, ["persist", "fingerprint"]);
  } finally {
    await h.cleanup();
  }
});

test("#3227: a failed reflection-only persist stays retryable instead of an empty success", async () => {
  const h = await makeHarness({ identityEnabled: true });
  try {
    h.setPersist(() => {
      throw new Error("synthetic reflection write failure");
    });
    h.setRespond(() => optionalOnlyResult({ identityReflection: "I should state uncertainty explicitly." }));
    await assert.rejects(runOptionalOnly(h, "reflection-persist-fails"), /synthetic reflection write failure/);
    assert.equal(h.persistCalls(), 1);
    assert.equal(h.recordedProcessedCount(), 0, "a dropped reflection must not be marked processed");
  } finally {
    await h.cleanup();
  }
});

test("half-open probe: a probe that cannot answer in time re-opens the breaker instead of holding every attempt", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 1,
    extractionBreakerCooldownMs: 0, // the next call flips open to half_open and probes
  });
  try {
    let calls = 0;
    const abortedWhenStopped: boolean[] = [];
    const coord = new ExtractionRunCoordinator({
      ...h.makeDeps(),
      halfOpenProbeTimeoutMs: 40,
      getExtraction: () => ({
        extract: async (_turns, _entities, signal) => {
          calls += 1;
          if (calls === 1) return failureResult("provider_retryable");
          // The probe: no answer until the caller gives up.
          const stopped = Promise.withResolvers<void>();
          signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
          await stopped.promise;
          abortedWhenStopped.push(signal?.aborted === true);
          return successResult();
        },
      }),
    });
    await h.run(coord, "fp-1"); // one failure opens the breaker
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "open");

    const guard = Promise.withResolvers<null>();
    const guardTimer = setTimeout(() => guard.resolve(null), 1_500);
    const outcome = await Promise.race([h.run(coord, "fp-2"), guard.promise]);
    clearTimeout(guardTimer);
    assert.ok(outcome !== null, "the probe is bounded, not held until the provider answers");
    assert.deepEqual(abortedWhenStopped, [true], "the in-flight request was cancelled");
    assert.equal(coord.getExtractionResilienceStatus().breaker.state, "open", "a timed-out probe re-opens the breaker");
    assert.equal(outcome.retainedBuffer, true, "the turns are kept for a retry");
  } finally {
    await h.cleanup();
  }
});

test("half-open probe timeout bounds only the probe: a normal attempt may run longer", async () => {
  const h = await makeHarness({ extractionRetryScheduleMs: [3_600_000] });
  try {
    const coord = new ExtractionRunCoordinator({
      ...h.makeDeps(),
      halfOpenProbeTimeoutMs: 20,
      getExtraction: () => ({
        extract: async () => {
          const slow = Promise.withResolvers<void>();
          setTimeout(() => slow.resolve(), 150);
          await slow.promise;
          return successResult();
        },
      }),
    });
    const outcome = await h.run(coord, "fp-1"); // breaker closed: no probe, no bound
    assert.equal(outcome.status, "completed");
  } finally {
    await h.cleanup();
  }
});

test("half-open probe timeout keeps the caller deadline enforced while the failure is recorded", async () => {
  const h = await makeHarness({
    extractionRetryScheduleMs: [3_600_000],
    extractionBreakerFailureThreshold: 1,
    extractionBreakerCooldownMs: 0,
  });
  try {
    let calls = 0;
    const coord = new ExtractionRunCoordinator({
      ...h.makeDeps(),
      halfOpenProbeTimeoutMs: 20,
      getExtraction: () => ({
        extract: async (_turns, _entities, signal) => {
          calls += 1;
          if (calls === 1) return failureResult("provider_retryable");
          const stopped = Promise.withResolvers<void>();
          signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
          await stopped.promise;
          return successResult();
        },
      }),
    });
    await h.run(coord, "fp-1"); // opens the breaker
    // Recording the probe failure must not outlive the caller deadline.
    const storage = await h.storageForNs("default");
    storage.updateMeta = () => new Promise<never>(() => {});
    const guard = Promise.withResolvers<"hung">();
    const guardTimer = setTimeout(() => guard.resolve("hung"), 2_000);
    const outcome = await Promise.race([
      coord
        .runExtraction(makeTurns("fp-2"), {
          skipCharThreshold: true,
          skipUserTurnThreshold: true,
          clearBufferAfterExtraction: false,
          bufferKey: "fp-2",
          deadlineMs: Date.now() + 300,
        })
        .then(() => "returned", () => "rejected"),
      guard.promise,
    ]);
    clearTimeout(guardTimer);
    assert.notEqual(outcome, "hung", "the caller deadline cut the hung metadata write");
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Chunked extraction (extractionPromptMaxChars): a claim whose turns exceed the
// per-call prompt budget splits across sequential extract() calls, every turn
// kept, and the partial results merge into one ExtractionResult.

test("chunked extraction splits an oversized claim across sequential calls, keeping every turn", async () => {
  const h = await makeHarness({ extractionPromptMaxChars: 5000 });
  try {
    const coord = h.newCoordinator();
    const calls: string[][] = [];
    h.setRespond((turns) => {
      calls.push(turns.map((turn) => turn.content.slice(-2)));
      return {
        facts: [
          { content: `fact-${calls.length}`, category: "fact", confidence: 0.9, tags: [] },
        ],
        profileUpdates: [],
        entities: [],
        questions: [],
      };
    });
    // SAFETY: the literal carries the fields BufferTurn requires (role,
    // content, timestamp); makeTurns uses the same assertion shape.
    const turns = Array.from({ length: 4 }, (_, i) => ({
      role: "user",
      content: `${"x".repeat(2400)}:${i}`,
      timestamp: "2026-07-15T00:00:00Z",
      persistProcessedFingerprint: true,
    })) as BufferTurn[];
    const result = await coord.runExtraction(turns, {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: false,
      bufferKey: "chunked-1",
    });
    assert.equal(result.status, "completed");
    assert.equal(calls.length, 2, "9600 chars over a 5000-char budget => two calls");
    const seen = calls.flat().sort();
    assert.deepEqual(seen, [":0", ":1", ":2", ":3"], "every turn went to exactly one call");
    assert.equal(h.persistCalls(), 1, "the merged result persists once");
  } finally {
    await h.cleanup();
  }
});

test("chunked extraction keeps the single-call failure surface when a chunk fails", async () => {
  const h = await makeHarness({ extractionPromptMaxChars: 5000 });
  try {
    const coord = h.newCoordinator();
    let n = 0;
    h.setRespond(() => {
      n += 1;
      return n === 2
        ? failureResult("provider_retryable")
        : successResult();
    });
    // SAFETY: the literal carries the fields BufferTurn requires (role,
    // content, timestamp); makeTurns uses the same assertion shape.
    const turns = Array.from({ length: 3 }, (_, i) => ({
      role: "user",
      content: "y".repeat(3000) + `${i}`,
      timestamp: "2026-07-15T00:00:00Z",
      persistProcessedFingerprint: true,
    })) as BufferTurn[];
    const result = await coord.runExtraction(turns, {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: false,
      bufferKey: "chunked-2",
    });
    assert.equal(result.status, "skipped");
    assert.equal(result.retainedBuffer, true, "a failed chunk retains the claim for retry");
  } finally {
    await h.cleanup();
  }
});

test("an abort that lands inside the retry gate does not orphan the extract promise (no unhandledRejection)", async () => {
  const h = await makeHarness();
  const unhandled: Error[] = [];
  const onUnhandled = (reason: Error): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    // Park the in-flight extraction inside the retry gate's meta load (the
    // gate catches non-deadline errors fail-open and continues).
    const storage = await h.storageForNs("default");
    const originalLoadMeta = storage.loadMeta.bind(storage);
    const entered = Promise.withResolvers<void>();
    const releaseMeta = Promise.withResolvers<void>();
    let blocked = false;
    storage.loadMeta = async () => {
      if (!blocked) {
        blocked = true;
        entered.resolve();
        await releaseMeta.promise;
      }
      return originalLoadMeta();
    };
    // A force-flush preemption aborts the running task's signal; the real
    // ExtractionEngine.extract throws the abort reason once the signal is
    // aborted (throwIfExtractionAborted).
    const abortController = new AbortController();
    h.setRespond(() => {
      throw abortController.signal.reason;
    });
    const coord = h.newCoordinator();
    // SAFETY: plain BufferTurn rows; makeTurns pins persistProcessedFingerprint
    // which would take the during_load_meta path instead of the retry gate.
    const turns = [
      { role: "user", content: "u:preempt inside the retry gate", timestamp: "2026-07-15T00:00:00Z" },
      { role: "assistant", content: "a:preempt inside the retry gate", timestamp: "2026-07-15T00:00:01Z" },
    ] as BufferTurn[];
    const run = coord.runExtraction(turns, {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: false,
      bufferKey: "preempt-retry-gate",
      abortSignal: abortController.signal,
    });
    await entered.promise;
    abortController.abort(preemptedExtractionError());
    releaseMeta.resolve();
    await assert.rejects(run);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(
      unhandled.map(String),
      [],
      `preempted extraction must not leave an unhandled rejection; got: ${unhandled.map(String).join("; ")}`,
    );
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await h.cleanup();
  }
});


// ---------------------------------------------------------------------------
// Aborted ASR turns (Workbooks #272) outside the model: dedupe and durable metadata
// ---------------------------------------------------------------------------

test("an aborted ASR turn does not reserve the extraction fingerprint of its final", async () => {
  const h = await makeHarness();
  try {
    const coord = h.newCoordinator();
    const at = "2026-12-21T12:00:00.000Z";
    const line = "use pnpm instead of npm here";

    assert.equal(coord.shouldQueueExtraction([{ role: "user", content: line, timestamp: at, asrPartial: true }]), true, "queued so the run clears it");
    assert.equal(coord.shouldQueueExtraction([{ role: "user", content: line, timestamp: at }]), true, "the final is admitted");
    assert.equal(coord.shouldQueueExtraction([{ role: "user", content: line, timestamp: at }]), false, "a repeated final still dedupes");
  } finally {
    await h.cleanup();
  }
});

test("a fingerprinted aborted ASR turn does not reserve its final either", async () => {
  const h = await makeHarness();
  try {
    const coord = h.newCoordinator();
    const base = { role: "user" as const, content: "signed", timestamp: "2026-12-21T12:00:00.000Z", turnFingerprint: "fp-1" };

    assert.equal(coord.shouldQueueExtraction([{ ...base, asrInterrupted: true }]), true, "queued so the run clears it");
    assert.equal(coord.shouldQueueExtraction([base]), true, "the final is admitted");
    assert.equal(coord.shouldQueueExtraction([base]), false, "a repeated final still dedupes");
  } finally {
    await h.cleanup();
  }
});

test("aborted ASR turns stay out of the memory box goal and the thread title", async () => {
  const h = await makeHarness({ memoryBoxesEnabled: true, threadingEnabled: true });
  try {
    const goals: Array<string | undefined> = [];
    const titles: string[] = [];
    const deps = h.makeDeps();
    const threading = deps.getThreading();
    deps.getThreading = () => ({
      ...threading,
      updateThreadTitle: async (_threadId: string, content: string) => {
        titles.push(content);
      },
    });
    deps.boxBuilderFor = () => ({
      onExtraction: async (input: { goal?: string }) => {
        goals.push(input.goal);
      },
    });
    const coord = new ExtractionRunCoordinator(deps);
    const turns: BufferTurn[] = [
      { role: "user", content: "so then the pricing tier we agreed", timestamp: "2026-12-21T12:00:00.000Z", asrInterrupted: true },
      { role: "assistant", content: "a:noted", timestamp: "2026-12-21T12:00:01.000Z" },
      { role: "user", content: "The vendor contract was signed on Tuesday.", timestamp: "2026-12-21T12:00:02.000Z" },
    ];

    await coord.runExtraction(turns, {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: false,
      bufferKey: "asr-durable",
    });

    assert.deepEqual(goals, ["The vendor contract was signed on Tuesday."], "the goal is the first committed user turn");
    assert.equal(titles.length, 1);
    assert.ok(!titles[0]?.includes("pricing tier we agreed"), "the title is built from committed speech only");
    assert.match(titles[0] ?? "", /vendor contract was signed/);
  } finally {
    await h.cleanup();
  }
});

test("#3909: mixed aborted turns never reach persistence metadata or faithfulness evidence", async () => {
  const h = await makeHarness({ temporalBiTemporal: true });
  try {
    const persisted: Array<{ validAt: string | undefined; evidence: string }> = [];
    const prompted: string[][] = [];
    const deps = h.makeDeps();
    const basePersist = deps.persistExtraction;
    deps.persistExtraction = async (
      result,
      storage,
      threadId,
      sourceContext,
      baseNamespace,
      scopeProfileWritePlan,
      sourceText,
      graphCaps,
      lifecycleCaps,
    ) => {
      persisted.push({ validAt: sourceContext?.validAt, evidence: String(sourceText ?? "") });
      return basePersist(result, storage, threadId, sourceContext, baseNamespace, scopeProfileWritePlan, sourceText, graphCaps, lifecycleCaps);
    };
    h.setRespond((received: BufferTurn[]) => {
      prompted.push(received.map((t) => t.content));
      return successResult();
    });
    const coord = new ExtractionRunCoordinator(deps);
    const turns: BufferTurn[] = [
      { role: "user", content: "The vendor contract was signed on Tuesday.", timestamp: "2026-12-21T12:00:00.000Z", sourceValidAt: "2026-12-21T12:00:00.000Z" },
      { role: "user", content: "so then the pricing tier we agreed", timestamp: "2026-12-21T12:00:06.000Z", sourceValidAt: "2026-12-21T12:00:06.000Z", asrInterrupted: true },
    ];

    const result = await coord.runExtraction(turns, {
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      clearBufferAfterExtraction: false,
      bufferKey: "asr-mixed-window",
    });

    assert.notEqual(result.reason, "empty_extraction_result");
    assert.equal(persisted.length, 1, "the committed line still extracts and persists");
    assert.equal(persisted[0]!.validAt, "2026-12-21T12:00:00.000Z", "validAt comes from the committed turn");
    assert.match(persisted[0]!.evidence, /vendor contract was signed/);
    assert.ok(!persisted[0]!.evidence.includes("pricing tier we agreed"), "the interrupted line is not faithfulness evidence");
    for (const prompt of prompted) {
      assert.ok(!prompt.some((c) => c.includes("pricing tier we agreed")), "the model never saw the interrupted line");
    }
  } finally {
    await h.cleanup();
  }
});
