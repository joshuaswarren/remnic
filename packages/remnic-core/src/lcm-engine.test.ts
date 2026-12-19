import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LcmArchive } from "./lcm/archive.js";
import { LcmEngine, extractLcmConfig } from "./lcm/engine.js";
import { openLcmDatabase } from "./lcm/schema.js";
import { estimateTokenCount } from "./token-estimate.js";
import type { PluginConfig } from "./types.js";

function createPluginConfig(memoryDir: string): PluginConfig {
  return {
    memoryDir,
    model: "test-model",
    reasoningEffort: "none",
    triggerMode: "smart",
    bufferMaxTurns: 10,
    bufferMaxMinutes: 10,
    consolidateEveryN: 10,
    highSignalPatterns: [],
    maxMemoryTokens: 2048,
    qmdEnabled: false,
    qmdCollection: "test",
    qmdMaxResults: 5,
    qmdTierMigrationEnabled: false,
    qmdTierDemotionMinAgeDays: 30,
    qmdTierDemotionValueThreshold: 0.1,
    qmdTierPromotionValueThreshold: 0.9,
    qmdTierParityGraphEnabled: false,
    qmdTierParityHiMemEnabled: false,
    qmdTierAutoBackfillEnabled: false,
    embeddingFallbackEnabled: false,
    embeddingFallbackProvider: "auto",
    openaiApiKey: undefined,
    openaiBaseUrl: undefined,
    debug: false,
    identityEnabled: false,
    identityContinuityEnabled: false,
    identityInjectionMode: "minimal",
    identityMaxInjectChars: 0,
    continuityIncidentLoggingEnabled: false,
    continuityAuditEnabled: false,
    injectQuestions: false,
    commitmentDecayDays: 30,
    workspaceDir: memoryDir,
    captureMode: "implicit",
    agentAccessHttp: {
      enabled: false,
      host: "127.0.0.1",
      port: 0,
      maxBodyBytes: 1024,
    },
    accessTrackingEnabled: false,
    accessTrackingBufferMaxSize: 100,
    recencyWeight: 1,
    boostAccessCount: false,
    recordEmptyRecallImpressions: false,
    queryExpansionEnabled: false,
    queryExpansionMaxQueries: 0,
    queryExpansionMinTokenLen: 0,
    rerankEnabled: false,
    rerankProvider: "local",
    rerankMaxCandidates: 0,
    rerankTimeoutMs: 0,
    rerankCacheEnabled: false,
    rerankCacheTtlMs: 0,
    feedbackEnabled: false,
    negativeExamplesEnabled: false,
    negativeExamplesPenaltyPerHit: 0,
    negativeExamplesPenaltyCap: 0,
    chunkingEnabled: false,
    chunkingTargetTokens: 0,
    chunkingMinTokens: 0,
    chunkingOverlapSentences: 0,
    contradictionDetectionEnabled: false,
    contradictionSimilarityThreshold: 0,
    contradictionMinConfidence: 0,
    contradictionAutoResolve: false,
    memoryLinkingEnabled: false,
    threadingEnabled: false,
    threadingGapMinutes: 0,
    summarizationEnabled: false,
    summarizationTriggerCount: 0,
    summarizationRecentToKeep: 0,
    summarizationImportanceThreshold: 0,
    summarizationProtectedTags: [],
    topicExtractionEnabled: false,
    topicExtractionTopN: 0,
    transcriptEnabled: false,
    transcriptRetentionDays: 0,
    transcriptSkipChannelTypes: [],
    transcriptRecallHours: 0,
    maxTranscriptTurns: 0,
    maxTranscriptTokens: 0,
    checkpointEnabled: false,
    checkpointTurns: 0,
    compactionResetEnabled: false,
    hourlySummariesEnabled: false,
    daySummaryEnabled: false,
    hourlySummaryCronAutoRegister: false,
    nightlyGovernanceCronAutoRegister: false,
    summaryRecallHours: 0,
    maxSummaryCount: 0,
    summaryModel: "test-model",
    hourlySummariesExtendedEnabled: false,
    hourlySummariesIncludeToolStats: false,
    hourlySummariesIncludeSystemMessages: false,
    hourlySummariesMaxTurnsPerRun: 0,
    conversationIndexEnabled: false,
    lcmEnabled: true,
    lcmLeafBatchSize: 1,
    lcmRollupFanIn: 4,
    lcmFreshTailTurns: 16,
    lcmMaxDepth: 5,
    lcmDeterministicMaxTokens: 128,
    lcmTelemetryPrefilterEnabled: true,
    lcmArchiveRetentionDays: 90,
    lcmRecallBudgetShare: 0.15,
    lcmObserveConcurrency: 1,
    messagePartsEnabled: true,
    messagePartsRecallMaxResults: 6,
  } as unknown as PluginConfig;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("LCM config clamps invalid batch sizes away from non-progressing values", () => {
  const cfg = extractLcmConfig({
    ...createPluginConfig("/tmp/remnic-lcm-config-test"),
    lcmLeafBatchSize: 0,
    lcmRollupFanIn: 0,
    lcmFreshTailTurns: -2,
    lcmMaxDepth: Number.NaN,
    lcmDeterministicMaxTokens: -1,
  } as unknown as PluginConfig);

  assert.equal(cfg.leafBatchSize, 1);
  assert.equal(cfg.rollupFanIn, 2);
  assert.equal(cfg.freshTailTurns, 1);
  assert.equal(cfg.maxDepth, 5);
  assert.equal(cfg.deterministicMaxTokens, 1);
});

test("LCM deterministically compresses mechanical telemetry without calling the summarizer", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-telemetry-prefilter-"),
  );
  let summarizeCalls = 0;

  try {
    const engine = new LcmEngine(
      {
        ...createPluginConfig(memoryDir),
        lcmLeafBatchSize: 8,
      } as PluginConfig,
      async () => {
        summarizeCalls += 1;
        throw new Error("summarizer should not run for mechanical telemetry");
      },
    );

    await engine.observeMessages("session-telemetry", [
      { role: "user", content: "[Action 1]: right" },
      { role: "assistant", content: "[Observation 1]: baba moved right" },
      { role: "user", content: "[Action 2]: up" },
      { role: "assistant", content: "[Observation 2]: wall blocks the path" },
      { role: "user", content: "[Action 3]: left" },
      { role: "assistant", content: "[Observation 3]: baba moved left" },
      { role: "user", content: "[Action 4]: wait" },
      { role: "assistant", content: "[Observation 4]: state unchanged" },
    ]);
    await engine.waitForSessionObserveIdle("session-telemetry");

    assert.equal(summarizeCalls, 0);
    const summary = await engine.describeContext("session-telemetry", 0, 0);
    assert.match(summary?.summary ?? "", /\[Action 1\]/);
    assert.equal(summary?.depth, 0);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("LCM persists fallback_reason when summarize degrades to deterministic truncation", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-fallback-reason-"),
  );

  try {
    // SAFETY: test fixture extends createPluginConfig with lcmLeafBatchSize only.
    const engine = new LcmEngine(
      {
        ...createPluginConfig(memoryDir),
        lcmLeafBatchSize: 2,
      } as PluginConfig,
      async () => null,
    );

    await engine.observeMessages("session-fallback", [
      { role: "user", content: "alpha" },
      { role: "assistant", content: "beta" },
    ]);
    await engine.waitForSessionObserveIdle("session-fallback");

    const db = openLcmDatabase(memoryDir);
    try {
      // SAFETY: engine observe wrote exactly one summary row for this session.
      const row = db
        .prepare(
          "SELECT escalation, fallback_reason FROM lcm_summary_nodes WHERE session_id = ?",
        )
        .get("session-fallback") as { escalation: number; fallback_reason: string };
      assert.equal(row.escalation, 2);
      assert.equal(row.fallback_reason, "llm_empty");
    } finally {
      db.close();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("LCM keeps semantic summarization when telemetry contains durable cues", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-telemetry-durable-cue-"),
  );
  let summarizeCalls = 0;

  try {
    const engine = new LcmEngine(
      {
        ...createPluginConfig(memoryDir),
        lcmLeafBatchSize: 8,
      } as PluginConfig,
      async () => {
        summarizeCalls += 1;
        return "semantic durable summary";
      },
    );

    await engine.observeMessages("session-telemetry", [
      { role: "user", content: "[Action 1]: right" },
      { role: "assistant", content: "[Observation 1]: remember this route preference" },
      { role: "user", content: "[Action 2]: up" },
      { role: "assistant", content: "[Observation 2]: wall blocks the path" },
      { role: "user", content: "[Action 3]: left" },
      { role: "assistant", content: "[Observation 3]: baba moved left" },
      { role: "user", content: "[Action 4]: wait" },
      { role: "assistant", content: "[Observation 4]: state unchanged" },
    ]);
    await engine.waitForSessionObserveIdle("session-telemetry");

    assert.equal(summarizeCalls, 1);
    const summary = await engine.describeContext("session-telemetry", 0, 0);
    assert.equal(summary?.summary, "semantic durable summary");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("observeMessages resolves before summarize finishes and background worker persists results", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-engine-"));
  const summarizeStarted = deferred<void>();
  const releaseSummarize = deferred<void>();
  let summarizeCalls = 0;

  try {
    const engine = new LcmEngine(
      createPluginConfig(memoryDir),
      async (text, targetTokens, aggressive) => {
        summarizeCalls += 1;
        summarizeStarted.resolve();
        await releaseSummarize.promise;
        return `summary:${aggressive ? "aggressive" : "normal"}:${targetTokens}:${text.length}`;
      },
    );

    const observePromise = engine.observeMessages("session-1", [
      { role: "user", content: "hello queued world" },
    ]);
    await observePromise;

    await summarizeStarted.promise;
    assert.equal(engine.observeQueueInFlightCount, 1);

    const beforeRelease = await engine.searchContextFull(
      "hello",
      10,
      "session-1",
    );
    assert.equal(beforeRelease.length, 1);
    assert.equal(
      beforeRelease[0]?.content.includes("hello queued world"),
      true,
    );

    releaseSummarize.resolve();
    await engine.waitForObserveQueueIdle();

    assert.equal(summarizeCalls, 1);
    assert.equal(engine.observeQueueInFlightCount, 0);
    assert.equal(engine.observeQueueDepth, 0);

    const afterRelease = await engine.searchContextFull(
      "queued",
      10,
      "session-1",
    );
    assert.equal(afterRelease.length, 1);

    const summary = await engine.describeContext("session-1", 0, 0);
    assert.equal(summary?.summary.startsWith("summary:"), true);
    assert.equal(summary?.turn_count, 1);
    assert.equal(summary?.depth, 0);
  } finally {
    releaseSummarize.resolve();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("observe queue honors configured concurrency across sessions", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-engine-concurrency-"),
  );
  const releaseSummaries = deferred<void>();
  const twoSummariesStarted = deferred<void>();
  const startedFor = new Set<string>();

  try {
    const engine = new LcmEngine(
      {
        ...createPluginConfig(memoryDir),
        lcmObserveConcurrency: 2,
      },
      async (text) => {
        if (text.includes("alpha")) {
          startedFor.add("session-1");
        }
        if (text.includes("bravo")) {
          startedFor.add("session-2");
        }
        if (startedFor.size === 2) {
          twoSummariesStarted.resolve();
        }
        await releaseSummaries.promise;
        return "summary";
      },
    );

    await engine.observeMessages("session-1", [
      { role: "user", content: "alpha" },
    ]);
    await engine.observeMessages("session-2", [
      { role: "user", content: "bravo" },
    ]);

    await twoSummariesStarted.promise;
    assert.equal(engine.observeQueueInFlightCount, 2);

    releaseSummaries.resolve();
    await engine.waitForObserveQueueIdle();

    assert.deepEqual([...startedFor].sort(), ["session-1", "session-2"]);
    assert.equal(engine.observeQueueInFlightCount, 0);
    assert.equal(engine.observeQueueDepth, 0);
  } finally {
    releaseSummaries.resolve();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("waitForSessionObserveIdle waits for deferred enqueue registration", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-engine-init-gap-"),
  );
  const summarizeStarted = deferred<void>();
  const releaseSummarize = deferred<void>();

  try {
    const engine = new LcmEngine(createPluginConfig(memoryDir), async () => {
      summarizeStarted.resolve();
      await releaseSummarize.promise;
      return "summary";
    });

    await engine.ensureInitialized();

    engine.enqueueObserveMessages("session-1", [
      { role: "user", content: "queued after init" },
    ]);

    let sessionIdleResolved = false;
    const sessionIdlePromise = engine
      .waitForSessionObserveIdle("session-1")
      .then(() => {
        sessionIdleResolved = true;
      });

    await Promise.resolve();
    await Promise.resolve();
    await summarizeStarted.promise;

    assert.equal(sessionIdleResolved, false);

    releaseSummarize.resolve();
    await sessionIdlePromise;
    assert.equal(sessionIdleResolved, true);
  } finally {
    releaseSummarize.resolve();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("#3077 waitForSessionObserveIdle rejects when aborted during wait", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-engine-abort-"));
  const summarizeStarted = deferred<void>();
  const releaseSummarize = deferred<void>();
  try {
    const engine = new LcmEngine(createPluginConfig(memoryDir), async () => {
      summarizeStarted.resolve();
      await releaseSummarize.promise;
      return "summary";
    });
    await engine.ensureInitialized();
    engine.enqueueObserveMessages("session-1", [{ role: "user", content: "queued after init" }]);
    const abort = new AbortController();
    const waiting = engine.waitForSessionObserveIdle("session-1", abort.signal);
    await summarizeStarted.promise;
    abort.abort();
    await assert.rejects(waiting, (err: unknown) => err instanceof Error && err.name === "AbortError");
  } finally {
    releaseSummarize.resolve();
    await rm(memoryDir, { recursive: true, force: true });
  }
});


test("#3077 preCompactionFlush rejects when aborted during summarization", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-engine-flush-abort-"));
  const summarizeStarted = deferred<void>();
  const releaseSummarize = deferred<void>();
  try {
    const engine = new LcmEngine(createPluginConfig(memoryDir), async () => {
      summarizeStarted.resolve();
      await releaseSummarize.promise;
      return "summary";
    });
    await engine.ensureInitialized();
    engine.enqueueObserveMessages("session-1", [{ role: "user", content: "queued after init" }]);
    const abort = new AbortController();
    const flushing = engine.preCompactionFlush("session-1", abort.signal);
    await summarizeStarted.promise;
    abort.abort();
    await assert.rejects(flushing, (err: unknown) => err instanceof Error && err.name === "AbortError");
  } finally {
    releaseSummarize.resolve();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("#3077 preCompactionFlush rethrows a non-AbortError abort reason", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-engine-flush-timeout-"));
  const summarizeStarted = deferred<void>();
  const releaseSummarize = deferred<void>();
  try {
    const engine = new LcmEngine(createPluginConfig(memoryDir), async () => {
      summarizeStarted.resolve();
      await releaseSummarize.promise;
      return "summary";
    });
    await engine.ensureInitialized();
    engine.enqueueObserveMessages("session-1", [{ role: "user", content: "queued after init" }]);
    const abort = new AbortController();
    const flushing = engine.preCompactionFlush("session-1", abort.signal);
    await summarizeStarted.promise;
    abort.abort(new Error("custom-cancel"));
    await assert.rejects(flushing, (err: unknown) => err instanceof Error && err.message === "custom-cancel");
  } finally {
    releaseSummarize.resolve();
    await rm(memoryDir, { recursive: true, force: true });
  }
});



test("waitForSessionObserveIdle resolves once the target session drains even if other work remains", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-engine-session-idle-"),
  );
  const summarizeStarted = deferred<void>();
  const releaseSummarize = deferred<void>();
  let firstSession = true;

  try {
    const engine = new LcmEngine(createPluginConfig(memoryDir), async () => {
      if (firstSession) {
        firstSession = false;
        summarizeStarted.resolve();
        await releaseSummarize.promise;
      }
      return "summary";
    });

    await engine.observeMessages("session-1", [
      { role: "user", content: "first" },
    ]);
    await summarizeStarted.promise;
    await engine.observeMessages("session-2", [
      { role: "user", content: "second" },
    ]);

    let sessionOneIdle = false;
    const sessionOneIdlePromise = engine
      .waitForSessionObserveIdle("session-1")
      .then(() => {
        sessionOneIdle = true;
      });

    await Promise.resolve();
    assert.equal(sessionOneIdle, false);

    releaseSummarize.resolve();
    await sessionOneIdlePromise;

    assert.equal(sessionOneIdle, true);
    assert.ok(
      engine.observeQueueInFlightCount > 0 || engine.observeQueueDepth > 0,
    );
    await engine.waitForObserveQueueIdle();
  } finally {
    releaseSummarize.resolve();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("pre-compaction lifecycle waits for queued observe work before summarizing and recording", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-compaction-observe-order-"),
  );
  const summarizeStarted = deferred<void>();
  const releaseSummarize = deferred<void>();

  try {
    const engine = new LcmEngine(createPluginConfig(memoryDir), async () => {
      summarizeStarted.resolve();
      await releaseSummarize.promise;
      return "summary";
    });

    await engine.ensureInitialized();
    engine.enqueueObserveMessages("session-compact", [
      { role: "user", content: "queued boundary marker" },
    ]);

    let flushResolved = false;
    let recordResolved = false;
    const flushPromise = engine.preCompactionFlush("session-compact").then(() => {
      flushResolved = true;
    });
    const recordPromise = engine
      .recordCompaction("session-compact", 100, 50)
      .then(() => {
        recordResolved = true;
      });

    await summarizeStarted.promise;
    await Promise.resolve();

    assert.equal(flushResolved, false);
    assert.equal(recordResolved, false);

    releaseSummarize.resolve();
    await Promise.all([flushPromise, recordPromise]);

    const archived = await engine.searchContextFull(
      "queued boundary",
      10,
      "session-compact",
    );
    assert.equal(archived.length, 1);

    const db = openLcmDatabase(memoryDir);
    try {
      const row = db
        .prepare(
          "SELECT msg_before, tokens_before, tokens_after FROM lcm_compaction_events WHERE session_id = ?",
        )
        .get("session-compact") as {
          msg_before: number;
          tokens_before: number;
          tokens_after: number;
        };
      assert.equal(row.msg_before, 0);
      assert.equal(row.tokens_before, 100);
      assert.equal(row.tokens_after, 50);
    } finally {
      db.close();
    }
  } finally {
    releaseSummarize.resolve();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("LCM normalizes session IDs across observe, stats, and clear", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-session-normalize-"),
  );

  try {
    const engine = new LcmEngine(createPluginConfig(memoryDir), async () => {
      return "summary";
    });

    await engine.observeMessages("  session-normalized  ", [
      { role: "user", content: "normalization marker alpha" },
    ]);
    await engine.waitForSessionObserveIdle("session-normalized");

    assert.equal((await engine.getStats("session-normalized")).totalMessages, 1);
    assert.equal((await engine.getStats("  session-normalized  ")).totalMessages, 1);
    assert.equal(
      (await engine.searchContextFull(
        "normalization",
        10,
        "session-normalized",
      )).length,
      1,
    );

    await engine.clearSession("  session-normalized  ");

    assert.equal((await engine.getStats("session-normalized")).totalMessages, 0);
    assert.equal(
      (await engine.searchContextFull(
        "normalization",
        10,
        "session-normalized",
      )).length,
      0,
    );

    await engine.observeMessages("   ", [
      { role: "user", content: "blank session should be ignored" },
    ]);
    await engine.waitForObserveQueueIdle();
    assert.equal((await engine.getStats()).totalMessages, 0);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("expandContext preserves distinct archive-row identity for duplicate turns", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-expand-identity-"),
  );

  try {
    const engine = new LcmEngine(
      createPluginConfig(memoryDir),
      async () => "summary",
    );
    await engine.ensureInitialized();

    const db = openLcmDatabase(memoryDir);
    let expected: ReturnType<LcmArchive["getMessages"]>;
    try {
      const archive = new LcmArchive(db);
      archive.appendMessages("session-expanded", [
        { turnIndex: 7, role: "user", content: "duplicate turn user" },
        {
          turnIndex: 7,
          role: "assistant",
          content: "duplicate turn assistant",
        },
      ]);
      expected = archive.getMessages("session-expanded", 7, 7);
    } finally {
      db.close();
    }

    assert.equal(expected.length, 2);
    const [firstDuplicate, secondDuplicate] = expected;
    assert.ok(firstDuplicate);
    assert.ok(secondDuplicate);
    assert.notEqual(firstDuplicate.id, secondDuplicate.id);

    const expanded = await engine.expandContext(
      "  session-expanded  ",
      7,
      7,
      100,
    );

    assert.deepEqual(
      expanded,
      expected.map(({ id, session_id, turn_index, role, content }) => ({
        id,
        session_id,
        turn_index,
        role,
        content,
      })),
    );
    assert.deepEqual(
      expanded.map(({ session_id }) => session_id),
      ["session-expanded", "session-expanded"],
    );
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("expandContext preserves first, middle, and last row identity when truncated", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-expand-truncated-identity-"),
  );

  try {
    const engine = new LcmEngine(
      createPluginConfig(memoryDir),
      async () => "summary",
    );
    await engine.ensureInitialized();

    const db = openLcmDatabase(memoryDir);
    let archived: ReturnType<LcmArchive["getMessages"]>;
    try {
      const archive = new LcmArchive(db);
      archive.appendMessages("session-truncated", [
        { turnIndex: 1, role: "user", content: "AAAAAAAA" },
        { turnIndex: 2, role: "assistant", content: "BBBBBBBB" },
        { turnIndex: 3, role: "user", content: "CCCCCCCC" },
        { turnIndex: 4, role: "assistant", content: "DDDDDDDD" },
      ]);
      archived = archive.getMessages("session-truncated", 1, 4);
    } finally {
      db.close();
    }

    assert.equal(archived.length, 4);
    const [first, middle, , last] = archived;
    assert.ok(first);
    assert.ok(middle);
    assert.ok(last);

    const expanded = await engine.expandContext(
      "  session-truncated  ",
      1,
      4,
      5,
    );

    assert.deepEqual(expanded, [
      {
        id: first.id,
        session_id: "session-truncated",
        turn_index: 1,
        role: "user",
        content: "AAAAAAAA",
      },
      {
        id: middle.id,
        session_id: "session-truncated",
        turn_index: 2,
        role: "assistant",
        content: "BBBBBBBB",
      },
      {
        id: last.id,
        session_id: "session-truncated",
        turn_index: 4,
        role: "assistant",
        content: "DDDD",
      },
    ]);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
test("expandContext applies token budgets to wide-script messages", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-expand-wide-script-"),
  );

  try {
    const engine = new LcmEngine(
      createPluginConfig(memoryDir),
      async () => "summary",
    );
    await engine.ensureInitialized();

    const db = openLcmDatabase(memoryDir);
    try {
      const archive = new LcmArchive(db);
      archive.appendMessages("session-wide-script", [
        { turnIndex: 1, role: "user", content: "日本語".repeat(40) },
        { turnIndex: 2, role: "assistant", content: "日本語".repeat(40) },
        { turnIndex: 3, role: "user", content: "日本語".repeat(40) },
      ]);
    } finally {
      db.close();
    }

    const expanded = await engine.expandContext(
      "session-wide-script",
      1,
      3,
      10,
    );

    assert.ok(
      expanded.reduce((sum, message) => sum + estimateTokenCount(message.content), 0) <= 10,
    );
    assert.ok(expanded.every((message) => message.content.length < 40));
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
test("expandContext preserves the final message at the smallest positive budget", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-expand-minimum-budget-"),
  );

  let engine: LcmEngine | undefined;
  try {
    engine = new LcmEngine(
      createPluginConfig(memoryDir),
      async () => "summary",
    );
    await engine.ensureInitialized();

    const db = openLcmDatabase(memoryDir);
    try {
      const archive = new LcmArchive(db);
      archive.appendMessages("session-minimum-budget", [
        { turnIndex: 1, role: "user", content: "first message" },
        { turnIndex: 2, role: "assistant", content: "最後のメッセージ" },
      ]);
    } finally {
      db.close();
    }

    const expanded = await engine.expandContext(
      "session-minimum-budget",
      1,
      2,
      1,
    );

    assert.equal(expanded.at(-1)?.turn_index, 2);
    assert.ok(
      expanded.reduce((sum, message) => sum + estimateTokenCount(message.content), 0) <= 1,
    );
  } finally {
    engine?.close();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("assembleRecallWithTrace preserves text and reports selected summary metadata", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-summary-receipts-"),
  );

  try {
    const engine = new LcmEngine(
      createPluginConfig(memoryDir),
      async () => "private summary body",
    );
    await engine.observeMessages(
      "private-session",
      Array.from({ length: 8 }, (_, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `private message ${index}`,
      })),
    );
    await engine.waitForSessionObserveIdle("private-session");

    const baseline = await engine.assembleRecall("private-session", 10_000);
    const traced = await engine.assembleRecallWithTrace(
      "private-session",
      10_000,
    );

    assert.equal(traced.text, baseline);
    assert.ok(traced.selectedSummaries.length > 0);
    assert.ok(
      traced.selectedSummaries.every((receipt) =>
        receipt.entryStart < receipt.entryEnd &&
        receipt.msgStart <= receipt.msgEnd
      ),
    );
    assert.equal(
      JSON.stringify(traced.selectedSummaries).includes("private summary body"),
      false,
    );
    assert.equal(
      JSON.stringify(traced.selectedSummaries).includes("private-session"),
      false,
    );
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("close prevents deferred observe work from reinitializing the engine", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-engine-close-"),
  );

  try {
    const engine = new LcmEngine(createPluginConfig(memoryDir), async () => {
      return "summary";
    });

    await engine.ensureInitialized();
    engine.close();

    // SAFETY: the private summarize job runner is called directly to prove a
    // closed engine never reopens.
    await (engine as any).processSummarizeJob("session-1");
    // A closed engine must reject acceptance: acknowledging a turn it can no
    // longer archive would claim a copy that does not exist.
    await assert.rejects(
      () =>
        engine.observeMessages("session-1", [
          { role: "user", content: "should not reopen" },
        ]),
      /closed/,
    );

    assert.equal((engine as any).db, null);
    assert.equal((engine as any).archive, null);
    assert.equal((engine as any).dag, null);
    assert.equal((engine as any).summarizer, null);
    assert.equal((engine as any).observeQueue, null);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("observeMessages stores structured message parts and file-aware recall finds them", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-message-parts-"),
  );

  try {
    const engine = new LcmEngine(createPluginConfig(memoryDir), async () => {
      return "summary";
    });

    await engine.observeMessages("session-1", [
      {
        role: "assistant",
        content: "Edited src/auth.ts to repair the login flow.",
        parts: [],
        rawContent: {
          content: [
            {
              type: "tool_use",
              name: "Edit",
              input: { path: "src/auth.ts" },
            },
          ],
        },
        sourceFormat: "anthropic",
      },
    ]);
    await engine.waitForSessionObserveIdle("session-1");

    const matches = await engine.searchStructuredParts(
      "session-1",
      "what changed in src/auth.ts.",
    );

    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.file_path, "src/auth.ts");
    assert.equal(matches[0]!.kind, "file_write");

    const section = engine.formatStructuredRecall(matches, 1000);
    assert.match(section, /Structured Session Matches/);
    assert.match(section, /src\/auth\.ts/);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("observeMessages derives message parts from content when rawContent is absent", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-message-parts-content-"),
  );

  try {
    const engine = new LcmEngine(createPluginConfig(memoryDir), async () => {
      return "summary";
    });

    await engine.observeMessages("session-1", [
      {
        role: "assistant",
        content: "Reviewed packages/remnic-core/src/auth.ts for the login fix.",
      },
    ]);
    await engine.observeMessages("session-2", [
      {
        role: "assistant",
        content: "Reviewed packages/remnic-core/src/other.ts for a different fix.",
      },
    ]);
    await engine.waitForSessionObserveIdle("session-1");
    await engine.waitForSessionObserveIdle("session-2");

    const matches = await engine.searchStructuredParts(
      "session-1",
      "what happened in packages/remnic-core/src/auth.ts",
    );

    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.session_id, "session-1");
    assert.equal(matches[0]!.file_path, "packages/remnic-core/src/auth.ts");
    assert.equal(matches[0]!.kind, "file_read");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("observeMessages does not capture message parts when disabled", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-message-parts-disabled-"),
  );

  try {
    const engine = new LcmEngine(
      {
        ...createPluginConfig(memoryDir),
        messagePartsEnabled: false,
      } as PluginConfig,
      async () => {
        return "summary";
      },
    );

    await engine.observeMessages("session-1", [
      {
        role: "assistant",
        content: "Reviewed packages/remnic-core/src/auth.ts for the login fix.",
        rawContent: {
          content: [
            {
              type: "tool_use",
              name: "Edit",
              input: { path: "packages/remnic-core/src/auth.ts" },
            },
          ],
        },
        sourceFormat: "anthropic",
      },
    ]);
    await engine.waitForSessionObserveIdle("session-1");

    const db = openLcmDatabase(memoryDir);
    try {
      const row = db
        .prepare("SELECT COUNT(*) AS count FROM lcm_message_parts")
        .get() as { count: number };
      assert.equal(row.count, 0);
    } finally {
      db.close();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("observeMessages preserves snake_case normalized part metadata", async () => {
  const memoryDir = await mkdtemp(
    path.join(os.tmpdir(), "engram-lcm-message-parts-snake-"),
  );

  try {
    const engine = new LcmEngine(createPluginConfig(memoryDir), async () => {
      return "summary";
    });

    await engine.observeMessages("session-1", [
      {
        role: "assistant",
        content: "Edited src/config.ts.",
        parts: [
          {
            kind: "file_write",
            payload: { path: "src/config.ts" },
            tool_name: "Edit",
            file_path: "src/config.ts",
          },
        ],
      },
    ]);
    await engine.waitForSessionObserveIdle("session-1");

    const matches = await engine.searchStructuredParts(
      "session-1",
      "what changed in src/config.ts",
    );

    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.file_path, "src/config.ts");
    assert.equal(matches[0]!.tool_name, "Edit");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
