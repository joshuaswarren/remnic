import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ReplayAdmissionRefusedError, StorageTargetRequiredError } from "../buffer-admission.js";
import type { AddTurnOutcome } from "../buffer-types.js";
import { SmartBuffer } from "../buffer.js";
import { parseConfig } from "../config.js";
import { oversizeSkipLogPath, type SkipLogEntry } from "../extraction-oversize-skip.js";
import type { BufferEntryState, BufferState, BufferTurn, PluginConfig } from "../types.js";
import { ingestReplayBatchBuffered } from "./turn-ingestion-buffered.js";
import type { TurnIngestionDeps } from "./turn-ingestion.js";

// Skip records are day-partitioned by persist time; tests read today's file.
const today = new Date().toISOString().slice(0, 10);

type Deps = Pick<TurnIngestionDeps, "config" | "buffer" | "lcmEngine" | "queueBufferedExtraction">;
type OutcomeRow = { bufferKey: string; turn: BufferTurn; outcome: AddTurnOutcome };
type TurnBatch = readonly { bufferKey: string; turns: readonly BufferTurn[] }[];
type QueueOpts = NonNullable<Parameters<Deps["queueBufferedExtraction"]>[2]>;
type FlushOpts = Parameters<StubBuffer["flushPendingSave"]>[0];
type CaptureCalls = { flushArgs: FlushOpts[] };

interface StubBuffer {
  addTurnsBounded(batches: readonly { bufferKey: string; turns: readonly BufferTurn[] }[]): Promise<OutcomeRow[] | null>;
  addTurnsBoundedForObserveReplay(
    batches: readonly { bufferKey: string; turns: readonly BufferTurn[] }[],
    admissionKey: string,
  ): Promise<OutcomeRow[] | null | "duplicate">;
  flushPendingSave(opts?: { throwOnFailure?: boolean; allowDeferral?: boolean; forceKeys?: ReadonlySet<string> }): Promise<void>;
}

function turn(content: string): BufferTurn {
  return { role: "user", content, timestamp: "2026-11-19T00:00:00.000Z" };
}

function okRows(batches: readonly { bufferKey: string; turns: readonly BufferTurn[] }[]): OutcomeRow[] {
  return batches.flatMap(({ bufferKey, turns }) =>
    turns.map((t) => ({ bufferKey, turn: t, outcome: { decision: "keep_buffering" } satisfies AddTurnOutcome })),
  );
}

function depsFor(overrides: {
  config?: PluginConfig;
  buffer?: Partial<StubBuffer>;
  lcmEngine?: Deps["lcmEngine"];
  queueBufferedExtraction?: Deps["queueBufferedExtraction"];
} = {}) {
  const calls: CaptureCalls = { flushArgs: [] };
  const buffer: StubBuffer = {
    addTurnsBounded: async (batches) => okRows(batches),
    addTurnsBoundedForObserveReplay: async (batches) => okRows(batches),
    flushPendingSave: async (opts) => {
      calls.flushArgs.push(opts);
    },
    ...overrides.buffer,
  };
  // SAFETY: the stub buffer implements only the three methods the buffered path calls.
  const deps = {
    config: overrides.config ?? parseConfig({ memoryDir: "/tmp/remnic-buffered-test" }),
    buffer,
    lcmEngine: overrides.lcmEngine ?? null,
    queueBufferedExtraction: overrides.queueBufferedExtraction ?? (async () => {}),
  } as Deps;
  return { deps, buffer, calls };
}

function configWithoutStorageTarget(): PluginConfig {
  const config = parseConfig({ memoryDir: "/tmp/remnic-buffered-test" });
  // SAFETY: removing the default namespace is the scenario under test.
  (config as { defaultNamespace?: string }).defaultNamespace = undefined;
  return config;
}

test("buffered ingest: no resolvable write target throws StorageTargetRequiredError", async () => {
  const { deps } = depsFor({ config: configWithoutStorageTarget() });

  await assert.rejects(
    ingestReplayBatchBuffered(deps, new Map([["s1", [turn("a")]]]), {}),
    StorageTargetRequiredError,
  );
});

test("buffered ingest: writeNamespaceOverride pins every turn and wins over the default namespace", async () => {
  let seenBatches: { bufferKey: string; turns: readonly BufferTurn[] }[] = [];
  const { deps } = depsFor({
    buffer: {
      addTurnsBounded: async (batches) => {
        seenBatches = batches.map((b) => ({ bufferKey: b.bufferKey, turns: b.turns }));
        return okRows(batches);
      },
    },
  });

  await ingestReplayBatchBuffered(deps, new Map([["s1", [turn("a"), turn("b")]]]), {
    writeNamespaceOverride: "ns-work",
  });

  assert.deepEqual(seenBatches[0]?.turns.map((t) => t.writeNamespaceOverride), ["ns-work", "ns-work"]);
  assert.ok(seenBatches[0]?.turns.every((t) => t.acceptedCapture === true));
});

test("buffered ingest: scope pins (principal, scope plan, coding context) are carried onto turns", async () => {
  let seenBatches: { bufferKey: string; turns: readonly BufferTurn[] }[] = [];
  const { deps } = depsFor({
    buffer: {
      addTurnsBounded: async (batches) => {
        seenBatches = batches.map((b) => ({ bufferKey: b.bufferKey, turns: b.turns }));
        return okRows(batches);
      },
    },
  });
  // SAFETY: the stub path never reads these positional arguments.
  const scopeProfileWritePlan = { writeNamespace: "ns-scoped" } as never;
  // SAFETY: same placeholder-only argument.
  const codingContext = { projectId: "p1" } as never;

  await ingestReplayBatchBuffered(deps, new Map([["s1", [turn("a")]]]), {
    writeNamespaceOverride: "ns-scoped",
    principalOverride: "agent-1",
    scopeProfileWritePlan,
    codingContext,
  });

  const pinned = seenBatches[0]?.turns[0];
  assert.equal(pinned?.principalOverride, "agent-1");
  assert.equal(pinned?.scopeProfileWritePlan, scopeProfileWritePlan);
  assert.equal(pinned?.codingContext, codingContext);
});

test("buffered ingest: an idempotency key routes to the observe-replay admission and 'duplicate' returns early", async () => {
  const { deps, calls } = depsFor({
    buffer: { addTurnsBoundedForObserveReplay: async () => "duplicate" },
  });
  let replayKey: string | undefined;
  // SAFETY: the stub narrows the interface signature to only the replay-key observation this test makes.
  deps.buffer.addTurnsBoundedForObserveReplay = (async (_b: TurnBatch, key: string) => {
    replayKey = key;
    return "duplicate";
    // SAFETY: same narrowing as above.
  }) as never;

  await ingestReplayBatchBuffered(deps, new Map([["s1", [turn("a")]]]), {
    writeNamespaceOverride: "ns-work",
    bufferAdmissionIdempotencyKey: "  replay-key-1  ",
  });

  assert.equal(replayKey, "replay-key-1");
  assert.equal(calls.flushArgs.length, 0, "a duplicate never reaches the save flush");
});

test("buffered ingest: admission refusal throws ReplayAdmissionRefusedError", async () => {
  const { deps } = depsFor({ buffer: { addTurnsBounded: async () => null } });

  await assert.rejects(
    ingestReplayBatchBuffered(deps, new Map([["s1", [turn("a")]]]), { writeNamespaceOverride: "ns-work" }),
    ReplayAdmissionRefusedError,
  );
});

test("buffered ingest: accepted batches flush the pending save and queue non-buffering outcomes", async () => {
  const queued: { turns: readonly BufferTurn[]; opts: QueueOpts }[] = [];
  const extractionTurn = turn("extracted");
  const { deps, calls } = depsFor({
    buffer: {
      addTurnsBounded: async (batches) =>
        batches.map(({ bufferKey, turns }) => ({
          bufferKey,
          turn: turns[0]!,
          outcome: { decision: "extract_now", extractionTurns: [extractionTurn] } satisfies AddTurnOutcome,
        })),
    },
    // SAFETY: the stub narrows the queue signature to the capture this test makes.
    queueBufferedExtraction: (async (turns: BufferTurn[], _reason: "trigger_mode" | "heartbeat_observer", opts: QueueOpts) => {
      queued.push({ turns, opts });
      // SAFETY: same narrowing as above.
    }) as never,
  });

  await ingestReplayBatchBuffered(deps, new Map([["s1", [turn("a")]]]), { writeNamespaceOverride: "ns-work" });

  assert.deepEqual(calls.flushArgs, [{
    throwOnFailure: true,
    allowDeferral: true,
    forceKeys: new Set(["s1"]),
  }]);
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0]?.turns, [extractionTurn]);
  assert.equal(queued[0]?.opts.bufferKey, "s1");
});

test("buffered ingest: keep_buffering outcomes queue nothing", async () => {
  let queued = 0;
  const { deps } = depsFor({
    // SAFETY: the counter stub takes no arguments.
    queueBufferedExtraction: (async () => {
      queued++;
      // SAFETY: same narrowing as above.
    }) as never,
  });

  await ingestReplayBatchBuffered(deps, new Map([["s1", [turn("a")]]]), { writeNamespaceOverride: "ns-work" });

  assert.equal(queued, 0);
});

test("buffered ingest: LCM archive observes raw turns per session and honors archiveLcm:false", async () => {
  const observed: { bufferKey: string; messages: unknown[] }[] = [];
  // SAFETY: the stub implements only the enabled flag and observeMessages the buffered path calls.
  const lcmEngine = {
    enabled: true,
    observeMessages: async (bufferKey: string, messages: unknown[]) => {
      observed.push({ bufferKey, messages });
    },
  } as Deps["lcmEngine"];
  const { deps } = depsFor({ lcmEngine });

  const bySession = new Map([
    ["s1", [turn("a1")]],
    ["s2", [turn("b1"), turn("b2")]],
  ]);
  await ingestReplayBatchBuffered(deps, bySession, { writeNamespaceOverride: "ns-work" });
  assert.deepEqual(
    observed.map((o) => ({ key: o.bufferKey, n: o.messages.length })),
    [
      { key: "s1", n: 1 },
      { key: "s2", n: 2 },
    ],
  );

  observed.length = 0;
  await ingestReplayBatchBuffered(deps, bySession, { writeNamespaceOverride: "ns-work", archiveLcm: false });
  assert.equal(observed.length, 0);
});

function realBufferDeps(config: PluginConfig, entries: Record<string, BufferEntryState>) {
  const initial: BufferState = { turns: [], lastExtractionAt: null, extractionCount: 0, entries };
  const storage = { loadBuffer: async () => structuredClone(initial), saveBuffer: async () => {} };
  // SAFETY: the stub implements the load/save surface SmartBuffer reads; the cast only satisfies StorageManager.
  const buffer = new SmartBuffer(config, storage as never);
  const deps: Deps = { config, buffer, lcmEngine: null, queueBufferedExtraction: async () => {} };
  return deps;
}

function heldTurns(sessionKey: string, count: number): BufferTurn[] {
  return Array.from({ length: count }, (_, i) => ({ ...turn(`held ${i}`), sessionKey, acceptedCapture: true }));
}

test("buffered ingest: a session at its turn cap is refused with the per-session turn cap reason, not entry capacity", async () => {
  const config = parseConfig({ memoryDir: "/tmp/remnic-buffered-test", bufferSaveDebounceMs: 0, bufferMaxTurnsPerSession: 4 });
  const deps = realBufferDeps(config, {
    "pi:full": { turns: heldTurns("pi:full", 4), lastExtractionAt: null, extractionCount: 0 },
  });

  await assert.rejects(
    ingestReplayBatchBuffered(deps, new Map([["pi:full", [turn("one too many")]]]), { writeNamespaceOverride: "ns-work" }),
    (err: Error) => {
      assert.ok(err instanceof ReplayAdmissionRefusedError, "still the retryable admission class");
      assert.match(err.message, /per-session turn cap \(4\)/);
      assert.match(err.message, /pi:full/);
      assert.doesNotMatch(err.message, /entry capacity/);
      return true;
    },
  );
});

test("buffered ingest: a new session refused at the session-entry cap keeps the entry capacity reason", async () => {
  const config = parseConfig({ memoryDir: "/tmp/remnic-buffered-test", bufferSaveDebounceMs: 0, bufferMaxSessions: 3 });
  const deps = realBufferDeps(config, {
    "pi:a": { turns: heldTurns("pi:a", 1), lastExtractionAt: null, extractionCount: 0 },
    "pi:b": { turns: heldTurns("pi:b", 1), lastExtractionAt: null, extractionCount: 0 },
  });

  await assert.rejects(
    ingestReplayBatchBuffered(deps, new Map([["pi:new", [turn("new session")]]]), { writeNamespaceOverride: "ns-work" }),
    (err: Error) => {
      assert.ok(err instanceof ReplayAdmissionRefusedError);
      assert.match(err.message, /session-entry cap \(3\)/);
      assert.match(err.message, /entry capacity/, "operators grepping the old text still find entry-cap refusals");
      assert.doesNotMatch(err.message, /per-session turn cap/);
      return true;
    },
  );
});

/** Override bag for parseConfig probes in the oversize-skip scenarios. */
interface ConfigOverrides {
  transcriptEnabled?: boolean;
  extractionOversizeSkipEnabled?: boolean;
  extractionOversizeMaxChars?: number;
  extractionOversizeSampleRate?: number;
}

function extractRows(batches: readonly { bufferKey: string; turns: readonly BufferTurn[] }[]): OutcomeRow[] {
  return batches.flatMap(({ bufferKey, turns }) =>
    turns.map((t) => ({
      bufferKey,
      turn: t,
      outcome: { decision: "extract_now", extractionTurns: [t] } satisfies AddTurnOutcome,
    })),
  );
}

async function withTempMemoryDir(run: (memoryDir: string) => Promise<void>): Promise<void> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-oversize-ingest-"));
  try {
    await run(memoryDir);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}

function oversizeConfig(memoryDir: string, overrides: ConfigOverrides = {}): PluginConfig {
  return parseConfig({
    memoryDir,
    transcriptEnabled: true,
    extractionOversizeSkipEnabled: true,
    extractionOversizeMaxChars: 100,
    ...overrides,
  });
}

test("buffered ingest oversize skip: oversized turn skips extraction admission, stays in transcript archive, and is logged", async () => {
  await withTempMemoryDir(async (memoryDir) => {
    const seenBatches: { bufferKey: string; turns: readonly BufferTurn[] }[] = [];
    const queuedTurns: BufferTurn[] = [];
    const observedLcmCounts: number[] = [];
    // SAFETY: the stub implements only the enabled flag and observeMessages the buffered path calls.
    const lcmEngine = {
      enabled: true,
      observeMessages: async (_bufferKey: string, messages: unknown[]) => {
        observedLcmCounts.push(messages.length);
      },
    } as Deps["lcmEngine"];
    let logExistedAtAdmission: boolean | undefined;
    const { deps } = depsFor({
      config: oversizeConfig(memoryDir),
      lcmEngine,
      buffer: {
        addTurnsBounded: async (batches) => {
          seenBatches.push(...batches.map((b) => ({ bufferKey: b.bufferKey, turns: b.turns })));
          // codex round 2: the skip record must be durable BEFORE admission
          // records its idempotency key, or a retry via "duplicate" can
          // never discover the excluded turn.
          logExistedAtAdmission = await readFile(oversizeSkipLogPath(memoryDir, today), "utf-8").then(
            () => true,
            () => false,
          );
          return extractRows(batches);
        },
      },
      // SAFETY: the stub narrows the option bag to the fields this test observes.
      queueBufferedExtraction: (async (turns: readonly BufferTurn[]) => {
        queuedTurns.push(...turns);
      }) as never,
    });

    const small = turn("small");
    const huge = { ...turn("x".repeat(1000)), role: "assistant" as const };
    await ingestReplayBatchBuffered(
      deps,
      new Map([["pi:s1", [small, huge]]]),
      { writeNamespaceOverride: "ns-work", transcriptDurableByTurn: [true, true] },
    );

    assert.deepEqual(
      seenBatches[0]?.turns.map((t) => t.content.length),
      [5],
      "only the small turn reaches extraction admission",
    );
    assert.deepEqual(observedLcmCounts, [2], "transcript/LCM archive still observes BOTH turns");
    assert.deepEqual(
      queuedTurns.map((t) => t.content.length),
      [5],
      "extraction queue never receives the oversized turn",
    );
    assert.equal(logExistedAtAdmission, true, "skip record durable before admission recorded the idempotency key");

    const raw = await readFile(oversizeSkipLogPath(memoryDir, today), "utf-8");
    // SAFETY: the writer emits exactly one JSON object per line; assertions pin its fields.
    const entry = JSON.parse(raw.trim()) as SkipLogEntry;
    assert.equal(entry.sessionKey, "pi:s1");
    assert.equal(entry.turnIndex, 1);
    assert.equal(entry.role, "assistant");
    assert.equal(entry.charLength, 1000);
    assert.equal(entry.oversizeMaxChars, 100);
    assert.equal(entry.writeNamespace, "ns-work");
    assert.ok(entry.transcriptSessionKey !== undefined && entry.transcriptSessionKey.length > 0);
    assert.ok(entry.contentFingerprint !== undefined && entry.contentFingerprint.length === 64);
    assert.ok(String(entry.transcriptPath).includes("transcripts"));
    assert.ok(String(entry.bufferPath).includes(path.join("state", "buffer")));
  });
});

test("buffered ingest oversize skip: default-off admits oversized turns unchanged and logs nothing", async () => {
  await withTempMemoryDir(async (memoryDir) => {
    const seenBatches: { bufferKey: string; turns: readonly BufferTurn[] }[] = [];
    const { deps } = depsFor({
      config: parseConfig({ memoryDir }),
      buffer: {
        addTurnsBounded: async (batches) => {
          seenBatches.push(...batches.map((b) => ({ bufferKey: b.bufferKey, turns: b.turns })));
          return extractRows(batches);
        },
      },
    });

    await ingestReplayBatchBuffered(
      deps,
      new Map([["pi:s1", [turn("small"), turn("x".repeat(1000))]]]),
      { writeNamespaceOverride: "ns-work" },
    );

    assert.deepEqual(
      seenBatches[0]?.turns.map((t) => t.content.length),
      [5, 1000],
      "flag off: both turns admitted exactly as before COS-825",
    );
    await assert.rejects(readFile(oversizeSkipLogPath(memoryDir, today), "utf-8"), /ENOENT/);
  });
});

test("buffered ingest oversize skip: duplicate admission does not double-log skips", async () => {
  await withTempMemoryDir(async (memoryDir) => {
    const { deps } = depsFor({
      config: oversizeConfig(memoryDir),
      buffer: { addTurnsBoundedForObserveReplay: async () => "duplicate" },
    });

    await ingestReplayBatchBuffered(
      deps,
      new Map([["pi:s1", [turn("x".repeat(1000))]]]),
      { writeNamespaceOverride: "ns-work", bufferAdmissionIdempotencyKey: "key-1", transcriptDurableByTurn: [true] },
    );

    // The retry appends BEFORE admission discovers the duplicate (the first
    // attempt's line is deduped by the writer's retry window); either way the
    // record exists exactly once for the replayer.
    const raw = await readFile(oversizeSkipLogPath(memoryDir, today), "utf-8");
    assert.equal(raw.trim().split("\n").length, 1);
  });
});

test("buffered ingest oversize skip: without transcript persistence oversized turns are admitted (no durable copy, no skip)", async () => {
  await withTempMemoryDir(async (memoryDir) => {
    const seenBatches: { bufferKey: string; turns: readonly BufferTurn[] }[] = [];
    const { deps } = depsFor({
      config: oversizeConfig(memoryDir, { transcriptEnabled: false }),
      buffer: {
        addTurnsBounded: async (batches) => {
          seenBatches.push(...batches.map((b) => ({ bufferKey: b.bufferKey, turns: b.turns })));
          return extractRows(batches);
        },
      },
    });

    await ingestReplayBatchBuffered(
      deps,
      new Map([["pi:s1", [turn("small"), turn("x".repeat(1000))]]]),
      { writeNamespaceOverride: "ns-work" },
    );

    assert.deepEqual(
      seenBatches[0]?.turns.map((t) => t.content.length),
      [5, 1000],
      "codex P1: skipping without a durable copy would lose the turn entirely",
    );
    await assert.rejects(readFile(oversizeSkipLogPath(memoryDir, today), "utf-8"), /ENOENT/);
  });
});

test("buffered ingest oversize skip: sample rate 1 admits oversized turns and logs nothing", async () => {
  await withTempMemoryDir(async (memoryDir) => {
    const seenBatches: { bufferKey: string; turns: readonly BufferTurn[] }[] = [];
    const { deps } = depsFor({
      config: oversizeConfig(memoryDir, { extractionOversizeSampleRate: 1 }),
      buffer: {
        addTurnsBounded: async (batches) => {
          seenBatches.push(...batches.map((b) => ({ bufferKey: b.bufferKey, turns: b.turns })));
          return extractRows(batches);
        },
      },
    });

    await ingestReplayBatchBuffered(
      deps,
      new Map([["pi:s1", [turn("small"), turn("x".repeat(1000))]]]),
      { writeNamespaceOverride: "ns-work" },
    );

    assert.deepEqual(seenBatches[0]?.turns.map((t) => t.content.length), [5, 1000]);
    await assert.rejects(readFile(oversizeSkipLogPath(memoryDir, today), "utf-8"), /ENOENT/);
  });
});

test("buffered ingest oversize skip: a failed transcript append admits the oversized turn", async () => {
  await withTempMemoryDir(async (memoryDir) => {
    const seenBatches: { bufferKey: string; turns: readonly BufferTurn[] }[] = [];
    const { deps } = depsFor({
      config: oversizeConfig(memoryDir),
      buffer: {
        addTurnsBounded: async (batches) => {
          seenBatches.push(...batches.map((b) => ({ bufferKey: b.bufferKey, turns: b.turns })));
          return extractRows(batches);
        },
      },
    });

    // Per-turn persistence result: the oversized turn's transcript append
    // FAILED, so skipping it would strand content the replay log cannot
    // recover. Admission must keep it (review: per-turn result, not the
    // config capability).
    await ingestReplayBatchBuffered(
      deps,
      new Map([["pi:s1", [turn("small"), turn("x".repeat(1000))]]]),
      { writeNamespaceOverride: "ns-work", transcriptDurableByTurn: [true, false] },
    );

    assert.deepEqual(
      seenBatches[0]?.turns.map((t) => t.content.length),
      [5, 1000],
      "no durable copy: the oversized turn is admitted as before",
    );
    await assert.rejects(readFile(oversizeSkipLogPath(memoryDir, today), "utf-8"), /ENOENT/);
  });
});

test("buffered ingest oversize skip: only the durably written oversized turn is skipped", async () => {
  await withTempMemoryDir(async (memoryDir) => {
    const seenBatches: { bufferKey: string; turns: readonly BufferTurn[] }[] = [];
    const { deps } = depsFor({
      config: oversizeConfig(memoryDir),
      buffer: {
        addTurnsBounded: async (batches) => {
          seenBatches.push(...batches.map((b) => ({ bufferKey: b.bufferKey, turns: b.turns })));
          return extractRows(batches);
        },
      },
    });

    const durable = { ...turn("x".repeat(1000)), role: "assistant" as const };
    const failed = { ...turn("y".repeat(1000)), role: "assistant" as const };
    await ingestReplayBatchBuffered(
      deps,
      new Map([["pi:s1", [durable, failed]]]),
      { writeNamespaceOverride: "ns-work", transcriptDurableByTurn: [true, false] },
    );

    assert.deepEqual(
      seenBatches[0]?.turns.map((t) => t.content),
      [failed.content],
      "only the turn whose transcript write failed stays in admission",
    );
    const raw = await readFile(oversizeSkipLogPath(memoryDir, today), "utf-8");
    // SAFETY: the writer emits one JSON object per line and never writes turn
    // text; the cast only types the parsed fields the assertions read.
    const entries = raw.trim().split("\n").map((line) => JSON.parse(line) as SkipLogEntry);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.charLength, 1000);
    assert.ok(!("content" in entries[0]), "the log never carries turn text");
  });
});

test("buffered ingest oversize skip: the skip record carries the connector provenance", async () => {
  await withTempMemoryDir(async (memoryDir) => {
    const { deps } = depsFor({ config: oversizeConfig(memoryDir) });

    const huge = { ...turn("x".repeat(1000)), role: "assistant" as const, sourceConnector: "pi" };
    await ingestReplayBatchBuffered(
      deps,
      new Map([["pi:s1", [huge]]]),
      { writeNamespaceOverride: "ns-work", transcriptDurableByTurn: [true] },
    );

    const raw = await readFile(oversizeSkipLogPath(memoryDir, today), "utf-8");
    // SAFETY: the writer emits exactly one JSON object per line; the cast
    // types the parsed fields this assertion pins.
    const entry = JSON.parse(raw.trim()) as SkipLogEntry & { sourceConnector?: string };
    assert.equal(entry.sourceConnector, "pi", "replay needs the connector to keep its authority class");
  });
});
