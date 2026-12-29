import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { parseConfig } from "./config.js";
import { eventually } from "./testing/orchestrator-lite.js";
import { LcmArchive } from "./lcm/archive.js";
import { LcmDag } from "./lcm/dag.js";
import { LcmEngine } from "./lcm/engine.js";
import { LcmWorkQueue } from "./lcm/queue.js";
import { ensureLcmStateDir, openLcmDatabase } from "./lcm/schema.js";
import { log } from "./logger.js";
import { LcmSummarizer } from "./lcm/summarizer.js";

function createConfig(memoryDir: string) {
  return parseConfig({
    memoryDir,
    lcmEnabled: true,
    lcmLeafBatchSize: 2,
    lcmRollupFanIn: 2,
    lcmFreshTailTurns: 16,
    lcmMaxDepth: 5,
    lcmDeterministicMaxTokens: 512,
    lcmTelemetryPrefilterEnabled: false,
    lcmArchiveRetentionDays: 90,
    lcmRecallBudgetShare: 0.15,
    lcmObserveConcurrency: 1,
    messagePartsEnabled: false,
  });
}

/** Second SQLite handle on the same file: proves content is durable on disk,
 * independent of the engine's in-memory queue state. */
function durableRowCount(memoryDir: string, sessionId: string): number {
  const db = openLcmDatabase(memoryDir);
  try {
    // SAFETY: the query returns exactly one aggregate column, `n`.
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM lcm_messages WHERE session_id = ?")
      .get(sessionId) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

function durableContents(memoryDir: string, sessionId: string): string[] {
  const db = openLcmDatabase(memoryDir);
  try {
    // SAFETY: the query returns the lcm_messages `content` column.
    const rows = db
      .prepare(
        "SELECT content FROM lcm_messages WHERE session_id = ? ORDER BY turn_index",
      )
      .all(sessionId) as Array<{ content: string }>;
    return rows.map((r) => r.content);
  } finally {
    db.close();
  }
}

function leafRanges(memoryDir: string, sessionId: string): Array<[number, number]> {
  const db = openLcmDatabase(memoryDir);
  try {
    // SAFETY: the query returns the summary node range columns.
    const rows = db
      .prepare(
        "SELECT msg_start, msg_end FROM lcm_summary_nodes WHERE session_id = ? AND depth = 0 ORDER BY msg_start",
      )
      .all(sessionId) as Array<{ msg_start: number; msg_end: number }>;
    return rows.map((r) => [r.msg_start, r.msg_end]);
  } finally {
    db.close();
  }
}

test("enqueueObserveMessages archives content durably before acknowledgement while the summarizer is blocked", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-durable-1-"));
  const { promise: summarizeStarted, resolve: resolveStarted } =
    Promise.withResolvers<void>();
  const { promise: releaseSummarize, resolve: resolveRelease } =
    Promise.withResolvers<void>();
  try {
    const engine = new LcmEngine(createConfig(dir), async () => {
      resolveStarted();
      await releaseSummarize;
      return "blocked summary";
    });

    await engine.enqueueObserveMessages("session-1", [
      { role: "user", content: "burst payload alpha" },
    ]);

    // Acknowledgement returned with the summarizer still parked: the payload
    // must already be in SQLite, not only in the in-memory queue.
    assert.equal(durableRowCount(dir, "session-1"), 1);
    assert.deepEqual(durableContents(dir, "session-1"), ["burst payload alpha"]);

    resolveRelease();
    await engine.waitForSessionObserveIdle("session-1");
    engine.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("burst enqueue keeps the pending queue metadata-only and every message lands in SQLite while summarization is blocked", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-durable-2-"));
  const { promise: releaseSummarize, resolve: resolveRelease } =
    Promise.withResolvers<void>();
  try {
    const engine = new LcmEngine(createConfig(dir), async () => {
      await releaseSummarize;
      return "blocked summary";
    });

    for (let i = 0; i < 30; i += 1) {
      await engine.enqueueObserveMessages("session-1", [
        { role: "user", content: `burst message ${i}` },
      ]);
    }

    // One running job plus one pending marker for the single session: the
    // queue never grows with the number of archived messages.
    assert.equal(engine.observeQueueDepth, 1);
    assert.equal(engine.observeQueueInFlightCount, 1);

    const contents = durableContents(dir, "session-1");
    assert.equal(contents.length, 30);
    assert.deepEqual(
      contents,
      Array.from({ length: 30 }, (_, i) => `burst message ${i}`),
    );

    resolveRelease();
    await engine.waitForSessionObserveIdle("session-1");
    engine.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("close-and-recreate recovers the full archived session and resumes outstanding summaries automatically", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-durable-3-"));
  const { promise: summarizeStarted, resolve: resolveStarted } =
    Promise.withResolvers<void>();
  const { promise: releaseSummarize, resolve: resolveRelease } =
    Promise.withResolvers<void>();
  try {
    const blockedEngine = new LcmEngine(createConfig(dir), async () => {
      resolveStarted();
      await releaseSummarize;
      return "never finishes";
    });
    for (let i = 0; i < 4; i += 1) {
      await blockedEngine.enqueueObserveMessages("session-1", [
        { role: "user", content: `crash survivor ${i}` },
      ]);
    }
    await summarizeStarted;
    // Simulated crash: drop the engine (and its in-flight summarize job).
    blockedEngine.close();
    resolveRelease();

    // Content survived the crash.
    assert.equal(durableRowCount(dir, "session-1"), 4);

    // Restart: outstanding complete batches must resume without any new observe.
    let summarizeCalls = 0;
    const resumedEngine = new LcmEngine(createConfig(dir), async () => {
      summarizeCalls += 1;
      return `resumed summary ${summarizeCalls}`;
    });
    await resumedEngine.waitForObserveQueueIdle();
    assert.ok(summarizeCalls >= 1, "startup resume must summarize outstanding batches");
    assert.deepEqual(leafRanges(dir, "session-1"), [
      [0, 1],
      [2, 3],
    ]);
    assert.equal(durableRowCount(dir, "session-1"), 4);

    resumedEngine.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unsummarized archive reads are bounded by the requested limit without dropping source rows", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-durable-4-"));
  try {
    await ensureLcmStateDir(dir);
    const db = openLcmDatabase(dir);
    const archive = new LcmArchive(db);
    for (let i = 0; i < 10; i += 1) {
      archive.appendMessage("session-1", i, "user", `bounded read ${i}`);
    }

    assert.equal(archive.getUnsummarizedMessages("session-1").length, 10);
    assert.equal(archive.getUnsummarizedMessages("session-1", 4).length, 4);
    assert.equal(archive.getUnsummarizedMessages("session-1", 0).length, 0);
    // Rows themselves untouched.
    assert.equal(archive.getMaxTurnIndex("session-1"), 9);
    assert.equal(durableRowCount(dir, "session-1"), 10);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("maxLeafBatches caps one summarize pass and repeated passes keep contiguous lineage", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-durable-5-"));
  try {
    await ensureLcmStateDir(dir);
    const db = openLcmDatabase(dir);
    const archive = new LcmArchive(db);
    const dag = new LcmDag(db);
    for (let i = 0; i < 6; i += 1) {
      archive.appendMessage("session-1", i, "user", `capped pass ${i}`);
    }
    const summarizer = new LcmSummarizer(archive, dag, async () => "cap summary", {
      leafBatchSize: 2,
      rollupFanIn: 2,
      maxDepth: 5,
      deterministicMaxTokens: 512,
      telemetryPrefilterEnabled: false,
    });

    assert.ok(
      (await summarizer.summarizeIncremental("session-1", { maxLeafBatches: 1 })) >= 1,
    );
    assert.equal(dag.getNodesAtDepth("session-1", 0).length, 1);
    assert.equal(archive.getUnsummarizedMessages("session-1").length, 4);

    await summarizer.summarizeIncremental("session-1", { maxLeafBatches: 1 });
    await summarizer.summarizeIncremental("session-1", { maxLeafBatches: 1 });
    assert.equal(dag.getNodesAtDepth("session-1", 0).length, 3);
    assert.equal(archive.getUnsummarizedMessages("session-1").length, 0);

    assert.deepEqual(
      dag.getNodesAtDepth("session-1", 0).map((l) => [l.msg_start, l.msg_end]),
      [
        [0, 1],
        [2, 3],
        [4, 5],
      ],
    );
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("enqueueObserveMessages rejects instead of silently claiming acceptance when initialization fails", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-durable-6-"));
  // memoryDir points at a regular file: ensureLcmStateDir cannot mkdir beneath it.
  const filePath = path.join(dir, "not-a-dir");
  await writeFile(filePath, "occupied", "utf8");
  try {
    const engine = new LcmEngine(createConfig(filePath), async () => "unused");
    let failure: unknown;
    try {
      await engine.enqueueObserveMessages("session-1", [
        { role: "user", content: "must not be claimed durable" },
      ]);
    } catch (err) {
      failure = err;
    }
    assert.ok(failure instanceof Error, "the archive failure must reject");
    // Nothing was archived: the failed init left no database behind.
    assert.equal(existsSync(path.join(filePath, "state")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a closed engine rejects acceptance instead of acknowledging an empty archive", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-closed-"));
  try {
    const engine = new LcmEngine(createConfig(dir), async () => "unused");
    await engine.ensureInitialized();
    engine.close();

    let failure: unknown;
    try {
      await engine.enqueueObserveMessages("session-1", [
        { role: "user", content: "must not be acknowledged" },
      ]);
    } catch (err) {
      failure = err;
    }
    assert.ok(failure instanceof Error, "a closed engine must reject acceptance");
    assert.match(failure.message, /closed/);
    assert.equal(durableRowCount(dir, "session-1"), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed summary pass is retried from the durable archive without a new observe", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-retry-"));
  try {
    const engine = new LcmEngine(createConfig(dir), async () => "retry summary");
    await engine.ensureInitialized();

    // Fail the first summary pass, then let the retry succeed.
    // SAFETY: the stub replaces the engine's own summarizer for this test.
    const summarizer = (engine as any).summarizer as {
      summarizeIncremental: (
        sessionId: string,
        options?: { maxLeafBatches?: number },
      ) => Promise<number>;
    };
    const realSummarize = summarizer.summarizeIncremental.bind(summarizer);
    let failNext = true;
    summarizer.summarizeIncremental = async (
      sessionId: string,
      options?: { maxLeafBatches?: number },
    ) => {
      if (failNext) {
        failNext = false;
        throw new Error("transient summary failure");
      }
      return realSummarize(sessionId, options);
    };

    await engine.enqueueObserveMessages("session-1", [
      { role: "user", content: "retry me" },
      { role: "assistant", content: "retry me too" },
    ]);

    // The durable backlog must be summarized by the retry alone: no new
    // observe, no restart.
    await eventually(
      async () => {
        const summary = await engine.describeContext("session-1", 0, 1);
        return summary?.depth === 0 ? true : null;
      },
      "the failed summary pass is retried",
    );
    assert.equal(durableRowCount(dir, "session-1"), 2);
    engine.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a summary pass that keeps failing is retried until it succeeds", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-retry-persist-"));
  try {
    const engine = new LcmEngine(createConfig(dir), async () => "persistent summary");
    await engine.ensureInitialized();

    // SAFETY: the test drives the engine's own retry pacing and summarizer.
    const internals = engine as any;
    internals.summarizeRetryBaseMs = 10;
    // SAFETY: the stub replaces the engine's own summarizer for this test.
    const summarizer = internals.summarizer as {
      summarizeIncremental: (
        sessionId: string,
        options?: { maxLeafBatches?: number },
      ) => Promise<number>;
    };
    const realSummarize = summarizer.summarizeIncremental.bind(summarizer);
    let failures = 0;
    summarizer.summarizeIncremental = async (
      sessionId: string,
      options?: { maxLeafBatches?: number },
    ) => {
      failures += 1;
      // More failures than any attempt budget would allow: the retry must
      // keep trying, not stop and strand the durable backlog.
      if (failures <= 7) throw new Error("persistent summary failure");
      return realSummarize(sessionId, options);
    };

    await engine.enqueueObserveMessages("session-1", [
      { role: "user", content: "keep retrying" },
      { role: "assistant", content: "keep retrying too" },
    ]);

    await eventually(
      async () => {
        const summary = await engine.describeContext("session-1", 0, 1);
        return summary?.depth === 0 ? true : null;
      },
      "the failing summary pass is retried until it succeeds",
    );
    assert.ok(failures > 7, `expected more than 7 attempts, got ${failures}`);
    assert.equal(durableRowCount(dir, "session-1"), 2);
    engine.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("closing the engine cancels a pending summary retry", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-retry-close-"));
  try {
    const engine = new LcmEngine(createConfig(dir), async () => "unused");
    await engine.ensureInitialized();

    // SAFETY: the test drives the engine's own retry pacing and summarizer.
    const internals = engine as any;
    internals.summarizeRetryBaseMs = 10_000;
    // SAFETY: the stub replaces the engine's own summarizer for this test.
    const summarizer = internals.summarizer as {
      summarizeIncremental: (
        sessionId: string,
        options?: { maxLeafBatches?: number },
      ) => Promise<number>;
    };
    summarizer.summarizeIncremental = async () => {
      throw new Error("permanent summary failure");
    };

    await engine.enqueueObserveMessages("session-1", [
      { role: "user", content: "pending retry" },
      { role: "assistant", content: "pending retry too" },
    ]);
    await eventually(
      async () => (internals.summarizeRetryTimers.size > 0 ? true : null),
      "a summary retry is pending",
    );

    engine.close();
    assert.equal(internals.summarizeRetryTimers.size, 0, "close must clear pending retries");
    assert.equal(internals.db, null, "close must not reinitialize the engine");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pre-compaction flush serializes with a pending summary retry", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-retry-flush-"));
  try {
    const engine = new LcmEngine(createConfig(dir), async () => "compaction summary");
    await engine.ensureInitialized();

    // SAFETY: the test drives the engine's own retry pacing and summarizer.
    const internals = engine as any;
    internals.summarizeRetryBaseMs = 10;
    // SAFETY: the stub replaces the engine's own summarizer for this test.
    const summarizer = internals.summarizer as {
      summarizeIncremental: (
        sessionId: string,
        options?: { maxLeafBatches?: number },
      ) => Promise<number>;
    };
    const realSummarize = summarizer.summarizeIncremental.bind(summarizer);
    let failures = 0;
    summarizer.summarizeIncremental = async (
      sessionId: string,
      options?: { maxLeafBatches?: number },
    ) => {
      failures += 1;
      if (failures === 1) throw new Error("transient summary failure");
      // Keep later passes busy long enough for a retry timer to fire mid-pass,
      // which is exactly the overlap a direct flush must not allow.
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 50));
      return realSummarize(sessionId, options);
    };

    await engine.enqueueObserveMessages("session-1", [
      { role: "user", content: "flush race" },
      { role: "assistant", content: "flush race too" },
    ]);

    // Compaction starts while the retry delay is still pending: the flush
    // must serialize behind the retry, not run a second pass beside it.
    await engine.preCompactionFlush("session-1");
    await engine.waitForObserveQueueIdle();

    assert.ok(failures >= 2, "the retry must have run before the flush");
    // Exactly one leaf for the batch: no duplicate summary ranges.
    assert.deepEqual(leafRanges(dir, "session-1"), [[0, 1]]);
    engine.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("no summary pass starts while a retry is pending for the session", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-retry-order-"));
  try {
    const engine = new LcmEngine(createConfig(dir), async () => "ordered summary");
    await engine.ensureInitialized();
    // Seed the archive directly: the backlog exists before any observe.
    await ensureLcmStateDir(dir);
    const seedDb = openLcmDatabase(dir);
    const seedArchive = new LcmArchive(seedDb);
    seedArchive.appendMessage("session-1", 0, "user", "order seed one");
    seedArchive.appendMessage("session-1", 1, "assistant", "order seed two");
    seedDb.close();

    // SAFETY: the test drives the engine's own retry pacing and summarizer.
    const internals = engine as any;
    internals.summarizeRetryBaseMs = 150;
    // SAFETY: the stub replaces the engine's own summarizer for this test.
    const summarizer = internals.summarizer as {
      summarizeIncremental: (
        sessionId: string,
        options?: { maxLeafBatches?: number },
      ) => Promise<number>;
    };
    const realSummarize = summarizer.summarizeIncremental.bind(summarizer);
    let failures = 0;
    const passOrder: Array<"background" | "direct" | "retry"> = [];
    summarizer.summarizeIncremental = async (
      sessionId: string,
      options?: { maxLeafBatches?: number },
    ) => {
      // A pass that starts while this session's retry timer is still pending
      // is either the armed retry or a racy direct flush; the flush must not
      // start until the retry has fired.
      const retryPending = internals.summarizeRetryTimers.has(sessionId);
      const label: (typeof passOrder)[number] =
        failures === 0 ? "background" : retryPending ? "direct" : "retry";
      passOrder.push(label);
      failures += 1;
      if (failures === 1) throw new Error("transient summary failure");
      return realSummarize(sessionId, options);
    };

    // The background pass fails and arms a 150ms retry; compaction starts
    // inside that window.
    await engine.enqueueObserveMessages("session-1", [
      { role: "user", content: "ordering one" },
      { role: "assistant", content: "ordering two" },
    ]);
    await engine.preCompactionFlush("session-1");
    await engine.waitForObserveQueueIdle();

    // The flush must serialize behind the armed retry, never start while the
    // retry timer is pending: no "direct" label may appear. The retry pass
    // covers both seeded batches; the flush pass then finds nothing left.
    assert.deepEqual(passOrder, ["background", "retry", "retry"]);
    assert.deepEqual(leafRanges(dir, "session-1"), [
      [0, 1],
      [2, 3],
    ]);
    engine.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an aborted idle wait releases the retry timer reference and close clears everything", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-retry-abort-"));
  try {
    const engine = new LcmEngine(createConfig(dir), async () => "unused");
    await engine.ensureInitialized();

    // SAFETY: the test drives the engine's own retry pacing and summarizer.
    const internals = engine as any;
    internals.summarizeRetryBaseMs = 60_000;
    // SAFETY: the stub replaces the engine's own summarizer for this test.
    const summarizer = internals.summarizer as {
      summarizeIncremental: (
        sessionId: string,
        options?: { maxLeafBatches?: number },
      ) => Promise<number>;
    };
    summarizer.summarizeIncremental = async () => {
      throw new Error("permanent summary failure");
    };

    await engine.enqueueObserveMessages("session-1", [
      { role: "user", content: "abort the wait" },
      { role: "assistant", content: "abort the wait too" },
    ]);
    await eventually(
      async () => (internals.summarizeRetryTimers.size > 0 ? true : null),
      "a summary retry is pending",
    );

    const abort = new AbortController();
    const waiting = engine.waitForSessionObserveIdle("session-1", abort.signal);
    await eventually(
      async () => (internals.summarizeRetryIdleWaiters.get("session-1") === 1 ? true : null),
      "the idle wait is parked on the retry and holds a reference",
    );

    abort.abort(new Error("caller gave up"));
    await assert.rejects(() => waiting);
    assert.equal(internals.summarizeRetryIdleWaiters.size, 0, "abort releases the idle-waiter reference");

    engine.close();
    assert.equal(internals.summarizeRetryTimers.size, 0, "close clears pending retries");
    assert.equal(internals.summarizeRetryWaiters.size, 0, "close resolves retry waiters");
    assert.equal(internals.summarizeRetryIdleWaiters.size, 0, "close clears idle-waiter counts");
    assert.equal(internals.db, null, "close does not reinitialize the engine");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an aborted global idle wait releases the retry timer reference", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-retry-abort-global-"));
  try {
    const engine = new LcmEngine(createConfig(dir), async () => "unused");
    await engine.ensureInitialized();

    // SAFETY: the test drives the engine's own retry pacing and summarizer.
    const internals = engine as any;
    internals.summarizeRetryBaseMs = 60_000;
    // SAFETY: the stub replaces the engine's own summarizer for this test.
    const summarizer = internals.summarizer as {
      summarizeIncremental: (
        sessionId: string,
        options?: { maxLeafBatches?: number },
      ) => Promise<number>;
    };
    summarizer.summarizeIncremental = async () => {
      throw new Error("permanent summary failure");
    };

    await engine.enqueueObserveMessages("session-1", [
      { role: "user", content: "abort the global wait" },
      { role: "assistant", content: "abort the global wait too" },
    ]);
    await eventually(
      async () => (internals.summarizeRetryTimers.size > 0 ? true : null),
      "a summary retry is pending",
    );

    const abort = new AbortController();
    const waiting = engine.waitForObserveQueueIdle(abort.signal);
    await eventually(
      async () => (internals.summarizeRetryIdleWaiters.get("session-1") === 1 ? true : null),
      "the global idle wait is parked on the retry and holds a reference",
    );

    abort.abort(new Error("caller gave up"));
    await assert.rejects(() => waiting);
    assert.equal(internals.summarizeRetryIdleWaiters.size, 0, "abort releases the global idle-waiter reference");

    engine.close();
    assert.equal(internals.summarizeRetryTimers.size, 0, "close clears pending retries");
    assert.equal(internals.summarizeRetryWaiters.size, 0, "close resolves retry waiters");
    assert.equal(internals.summarizeRetryIdleWaiters.size, 0, "close clears idle-waiter counts");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an aborted global idle wait rejects while a summary job is still in flight", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-global-idle-abort-"));
  try {
    const engine = new LcmEngine(createConfig(dir), async () => "unused");
    await engine.ensureInitialized();

    // SAFETY: the stub replaces the engine's own summarizer: hold the first
    // pass in flight so the wait is parked on the observe queue, not a retry.
    let releaseFirstPass!: () => void;
    const firstPassBlocked = new Promise<void>((resolve) => {
      releaseFirstPass = resolve;
    });
    let firstPassEntered = false;
    // SAFETY: the stub replaces the engine's own summarizer for this test.
    const summarizer = (engine as any).summarizer as {
      summarizeIncremental: (
        sessionId: string,
        options?: { maxLeafBatches?: number },
      ) => Promise<number>;
    };
    summarizer.summarizeIncremental = async () => {
      firstPassEntered = true;
      await firstPassBlocked;
      return 1;
    };

    await engine.enqueueObserveMessages("session-1", [
      { role: "user", content: "abort mid job" },
      { role: "assistant", content: "abort mid job too" },
    ]);
    await eventually(
      async () => (firstPassEntered ? true : null),
      "the summary pass is in flight",
    );

    const abort = new AbortController();
    const waiting = engine.waitForObserveQueueIdle(abort.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    abort.abort(new Error("caller gave up"));
    await assert.rejects(() => waiting);

    releaseFirstPass();
    engine.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Spawn a real one-shot host child process with the shared engine setup.
 * The retry timer is the only handle a quiet host has left: `mode` decides
 * whether it parks an explicit global idle wait before ending its script. */
function spawnOneShotHost(
  memoryDir: string,
  mode: "global-idle" | "background",
  moduleUrl: (name: string) => string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const childSource = [
    // Child is a spawned `node -e` script receiving module URLs via argv:
    // static imports are impossible for runtime-selected specifiers here.
    `const [engineUrl, configUrl, memoryDir, mode] = process.argv.slice(1);`,
    `const { LcmEngine } = await import(engineUrl);`,
    `const { parseConfig } = await import(configUrl);`,
    `const engine = new LcmEngine(parseConfig({`,
    `  memoryDir, lcmEnabled: true, lcmLeafBatchSize: 2, lcmRollupFanIn: 2,`,
    `  lcmFreshTailTurns: 16, lcmMaxDepth: 5, lcmDeterministicMaxTokens: 512,`,
    `  lcmTelemetryPrefilterEnabled: false, lcmArchiveRetentionDays: 90,`,
    `  lcmRecallBudgetShare: 0.15, lcmObserveConcurrency: 1, messagePartsEnabled: false,`,
    `}), async () => "host summary");`,
    `await engine.ensureInitialized();`,
    `engine.summarizeRetryBaseMs = 150;`,
    // SAFETY: stub replaces the engine's own summarizer. "global-idle" fails
    // exactly once so a genuine retry pass runs against the real archive;
    // "background" fails forever so a wrongly referenced timer would keep
    // the host alive on an endless retry loop.
    `const summarizer = engine.summarizer;`,
    `if (mode === "global-idle") {`,
    `  const realSummarize = summarizer.summarizeIncremental.bind(summarizer);`,
    `  let failedOnce = false;`,
    `  summarizer.summarizeIncremental = async (sessionId, options) => {`,
    `    if (!failedOnce) { failedOnce = true; throw new Error("transient summary failure"); }`,
    `    return realSummarize(sessionId, options);`,
    `  };`,
    `} else {`,
    `  summarizer.summarizeIncremental = async () => { throw new Error("permanent summary failure"); };`,
    `}`,
    `await engine.enqueueObserveMessages("session-1", [`,
    `  { role: "user", content: "one-shot host" },`,
    `  { role: "assistant", content: "one-shot host too" },`,
    `]);`,
    // Wait (referenced) until the failed pass really left a retry pending.
    `for (let i = 0; i < 200 && engine.summarizeRetryTimers.size === 0; i++) {`,
    `  await new Promise((resolve) => setTimeout(resolve, 10));`,
    `}`,
    `if (engine.summarizeRetryTimers.size === 0) {`,
    `  process.stdout.write("NO_RETRY_PENDING\\n");`,
    `  process.exit(5);`,
    `}`,
    `if (mode === "background") {`,
    // No explicit wait: the unreferenced retry is pure background work and
    // must not keep the host alive. Natural exit proves it.
    `  process.stdout.write("RETRY_PENDING_NO_WAITER\\n");`,
    `} else {`,
    `  process.on("beforeExit", () => {`,
    `    process.stdout.write("PREMATURE_EXIT_UNDER_WAIT\\n");`,
    `    process.exitCode = 3;`,
    `  });`,
    `  const startedAt = Date.now();`,
    `  await engine.waitForObserveQueueIdle();`,
    `  if (Date.now() - startedAt < 100) {`,
    `    process.stdout.write("WAIT_RETURNED_EARLY " + (Date.now() - startedAt) + "\\n");`,
    `    process.exit(4);`,
    `  }`,
    `  const summary = await engine.describeContext("session-1", 0, 1);`,
    `  if (summary?.depth !== 0) {`,
    `    process.stdout.write("RETRY_WORK_MISSING " + String(summary?.depth) + "\\n");`,
    `    process.exit(6);`,
    `  }`,
    `  process.stdout.write("GLOBAL_IDLE_RESOLVED\\n");`,
    `  process.exit(0);`,
    `}`,
    "",
  ].join("\n");
  const child = spawn(
    process.execPath,
    [
      "--import", "tsx", "-e", childSource,
      moduleUrl("./lcm/engine.js"),
      moduleUrl("./config.js"),
      memoryDir,
      mode,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const { promise, resolve, reject } = Promise.withResolvers<{
    code: number | null;
    stdout: string;
    stderr: string;
  }>();
  // A one-shot host must settle in seconds; a wrongly referenced retry loop
  // never exits, so the deadline kill is part of the assertion.
  const deadline = setTimeout(() => {
    child.kill("SIGKILL");
    reject(new Error(`one-shot host (${mode}) did not exit within 10s; stderr: ${stderr || "(empty)"}`));
  }, 10_000);
  child.on("error", (err) => {
    clearTimeout(deadline);
    reject(err);
  });
  child.on("close", (code) => {
    clearTimeout(deadline);
    resolve({ code, stdout, stderr });
  });
  return promise;
}

// EXCEPTION (real timers): this test exercises genuine event-loop liveness —
// whether a real unref'd retry timer keeps a one-shot host alive. Fake timers
// cannot represent unref/ref or event-loop exhaustion, so real wall-clock
// backoff (150ms) is the subject under test, not an accidental delay.
test("a one-shot host survives a pending summary retry only while an idle wait is parked on it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-retry-host-"));
  try {
    const moduleUrl = (name: string) => new URL(name, import.meta.url).href;

    // Parked on the global idle wait: the host must stay alive while the
    // retry timer pends, the retry must really fire and finish the work,
    // and only then may the host exit.
    const startedAt = Date.now();
    const idleHost = await spawnOneShotHost(dir, "global-idle", moduleUrl);
    assert.equal(
      idleHost.code,
      0,
      `host parked on global idle must exit cleanly; stderr: ${idleHost.stderr || "(empty)"}`,
    );
    assert.ok(
      idleHost.stdout.includes("GLOBAL_IDLE_RESOLVED"),
      `global idle wait must resolve via the retry; got: ${idleHost.stdout}`,
    );
    assert.ok(
      !idleHost.stdout.includes("PREMATURE_EXIT_UNDER_WAIT"),
      "host must not exit under the parked global idle wait",
    );
    assert.ok(
      Date.now() - startedAt >= 100,
      "the global idle wait must span the real retry backoff",
    );

    // No idle wait: the pending retry stays unreferenced background work and
    // the host must still exit promptly (the previous referenced-timer bug).
    const backgroundHost = await spawnOneShotHost(dir, "background", moduleUrl);
    assert.equal(
      backgroundHost.code,
      0,
      `host with no idle waiter must not be kept alive by the retry; stderr: ${backgroundHost.stderr || "(empty)"}`,
    );
    assert.ok(
      backgroundHost.stdout.includes("RETRY_PENDING_NO_WAITER"),
      `expected a pending retry at exit; got: ${backgroundHost.stdout}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** An archive whose sessions each hold a full unsummarized batch, as a crash leaves it. */
async function withUnsummarizedArchive(sessions: string[], fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-lcm-resume-walk-"));
  try {
    await ensureLcmStateDir(dir);
    const db = openLcmDatabase(dir);
    const archive = new LcmArchive(db);
    for (const session of sessions) {
      archive.appendMessages(session, Array.from({ length: 2 }, (_, i) => ({ turnIndex: i, role: "user", content: `${session} turn ${i}` })), { messagePartsEnabled: false });
    }
    db.close();
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the restart resume lets other work run between sessions and still summarizes all of them", async () => {
  const sessions = Array.from({ length: 60 }, (_, i) => `session-${String(i).padStart(2, "0")}`);
  await withUnsummarizedArchive(sessions, async (dir) => {
    const summarized = new Set<string>();
    const engine = new LcmEngine(createConfig(dir), async (text) => {
      const session = /session-\d+/.exec(text)?.[0];
      if (session) summarized.add(session);
      return "summary";
    });
    try {
      await engine.ensureInitialized();
      assert.ok(engine.observeQueueDepth + engine.observeQueueInFlightCount < sessions.length, "init must not wait for the whole walk");
      let turns = 0;
      const timer = setInterval(() => (turns += 1), 0);
      await engine.waitForObserveQueueIdle();
      clearInterval(timer);
      assert.ok(turns > 0, "timers must run while the walk goes on");
      assert.deepEqual([...summarized].sort(), sessions);
    } finally {
      engine.close();
    }
  });
});

test("a session someone waits for is resumed first and never queued again behind them", async (t) => {
  const enqueue = t.mock.method(LcmWorkQueue.prototype, "enqueue");
  const queued = (session: string) => enqueue.mock.calls.filter((call) => call.arguments[0] === session).length;
  const sessions = Array.from({ length: 40 }, (_, i) => `session-${String(i).padStart(2, "0")}`);
  const wanted = "session-10";
  await withUnsummarizedArchive(sessions, async (dir) => {
    let passes = 0;
    const summarizing = Promise.withResolvers<void>();
    const engine = new LcmEngine(createConfig(dir), async (text) => {
      if (text.includes(wanted)) {
        passes += 1;
        await summarizing.promise;
      }
      return "summary";
    });
    try {
      const idle = engine.waitForSessionObserveIdle(wanted);
      // The walk passes this session before its summary is written, so its turns still look unsummarized.
      await eventually(async () => queued("session-39") > 0, "the walk to reach the last session", 30_000);
      summarizing.resolve();
      await idle;
      assert.equal(passes, 1, "the wait must cover the resumed work of this session");
      await engine.waitForObserveQueueIdle();
      assert.equal(queued(wanted), 1, "the walk must skip a session that was resumed ahead of it");
      assert.equal(queued("session-20"), 1);
      assert.equal(passes, 1);
    } finally {
      summarizing.resolve();
      engine.close();
    }
  });
});

test("closing the engine during the resume walk stops it quietly", async (t) => {
  const errors = t.mock.method(log, "error", () => undefined);
  const sessions = Array.from({ length: 200 }, (_, i) => `session-${i}`);
  await withUnsummarizedArchive(sessions, async (dir) => {
    let failures = 0;
    const onRejection = () => {
      failures += 1;
    };
    process.on("unhandledRejection", onRejection);
    try {
      const engine = new LcmEngine(createConfig(dir), async () => "summary");
      await engine.ensureInitialized();
      engine.close();
      await sleep(50);
      assert.equal(failures, 0);
      const walkErrors = errors.mock.calls.filter((call) => String(call.arguments[0]).includes("resume walk"));
      assert.equal(walkErrors.length, 0, "a step on the closed database would be logged");
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });
});
