import assert from "node:assert/strict";
import test from "node:test";

import { SmartBuffer } from "./buffer.js";
import { parseConfig } from "./config.js";
import {
  recordExtractionLlmFailure,
  resetExtractionLlmHealthForTests,
} from "./extraction-llm-health.js";
import {
  ExtractionLivenessWarnThrottle,
  evaluateExtractionLiveness,
  parseExtractionLivenessConfig,
  renderExtractionLivenessStats,
  resolveExtractionLivenessConfig,
  summarizeExtractionLiveness,
  type ExtractionBufferSnapshot,
  type ExtractionLivenessStatus,
} from "./extraction-liveness.js";
import type { BufferState, BufferTurn } from "./types.js";

const NOW = 1_700_000_000_000;
const WINDOW = 1000;

test("a recent extraction provider failure degrades pending work immediately", () => {
  const backlog = snapshot({ bufferedSessionCount: 1, pendingTurnCount: 2 });
  const assessment = {
    config: { enabled: true, staleWindowMs: WINDOW },
    lastExtractionAt: new Date(NOW - 1).toISOString(),
    nowMs: NOW,
    llmFailureReason: "synthetic_provider_unavailable",
  };

  const failed = evaluateExtractionLiveness({ ...assessment, snapshot: backlog });
  assert.equal(failed.degraded, true);
  assert.match(failed.degradedReason ?? "", /synthetic_provider_unavailable/);
  assert.equal(evaluateExtractionLiveness({ ...assessment, snapshot: snapshot() }).degraded, false);
  assert.equal(evaluateExtractionLiveness({ ...assessment, snapshot: backlog, llmFailureReason: null }).degraded, false);
  assert.equal(evaluateExtractionLiveness({
    ...assessment,
    config: { ...assessment.config, enabled: false },
    snapshot: backlog,
  }).degraded, false);
});

function turn(timestamp: string, content = "hi"): BufferTurn {
  return { role: "user", content, timestamp };
}

function snapshot(over: Partial<ExtractionBufferSnapshot> = {}): ExtractionBufferSnapshot {
  return { bufferedSessionCount: 0, pendingTurnCount: 0, oldestTurnTimestamp: null, ...over };
}

class FakeBufferStorage {
  constructor(private readonly initial: BufferState) {}
  async loadBuffer(): Promise<BufferState> {
    return structuredClone(this.initial);
  }
  async saveBuffer(): Promise<void> {}
}

function bufferFor(state: BufferState): SmartBuffer {
  return new SmartBuffer(
    parseConfig({}),
    new FakeBufferStorage(state) as unknown as ConstructorParameters<typeof SmartBuffer>[1],
  );
}

// ── parseExtractionLivenessConfig ────────────────────────────────────────────

test("parseExtractionLivenessConfig: defaults enabled=true, staleWindowMs=24h", () => {
  assert.deepEqual(parseExtractionLivenessConfig({}), {
    enabled: true,
    staleWindowMs: 86_400_000,
  });
});

test("parseExtractionLivenessConfig: coerces string/boolean falsy opt-outs (§24)", () => {
  assert.equal(parseExtractionLivenessConfig({ extractionLiveness: { enabled: "false" } }).enabled, false);
  assert.equal(parseExtractionLivenessConfig({ extractionLiveness: { enabled: "0" } }).enabled, false);
  assert.equal(parseExtractionLivenessConfig({ extractionLiveness: { enabled: false } }).enabled, false);
  assert.equal(parseExtractionLivenessConfig({ extractionLiveness: { enabled: "true" } }).enabled, true);
});

test("parseExtractionLivenessConfig: honors a valid integer staleWindowMs (number or string)", () => {
  assert.equal(parseExtractionLivenessConfig({ extractionLiveness: { staleWindowMs: 5000 } }).staleWindowMs, 5000);
  assert.equal(parseExtractionLivenessConfig({ extractionLiveness: { staleWindowMs: "7000" } }).staleWindowMs, 7000);
});

test("parseExtractionLivenessConfig: rejects fractional/non-positive/non-numeric staleWindowMs (§1/§17/§39)", () => {
  // Fractional values must be REJECTED, not floored: "0.5"→0 would make every
  // backlog instantly stale and 1.9→1 is a silent reinterpretation.
  for (const bad of ["0.5", 1.9, 0, -5, "abc"]) {
    assert.throws(
      () => parseExtractionLivenessConfig({ extractionLiveness: { staleWindowMs: bad } }),
      /staleWindowMs must be an integer greater than or equal to 1/,
      `expected ${JSON.stringify(bad)} to be rejected`,
    );
  }
});

test("parseExtractionLivenessConfig: rejects an explicit null staleWindowMs; only an absent key defaults (round 9 finding 1 parity)", () => {
  // An explicit `null` is invalid input, not "use the default" — mirrors
  // config.ts parseIntegerInClosedRange. Only an absent key (undefined) defaults.
  assert.throws(
    () => parseExtractionLivenessConfig({ extractionLiveness: { staleWindowMs: null } }),
    /staleWindowMs must be an integer greater than or equal to 1/,
  );
  assert.equal(
    parseExtractionLivenessConfig({ extractionLiveness: { staleWindowMs: undefined } }).staleWindowMs,
    86_400_000,
  );
});

test("parseExtractionLivenessConfig: rejects a non-object block", () => {
  assert.throws(() => parseExtractionLivenessConfig({ extractionLiveness: 5 }), /must be a plain object/);
  assert.throws(() => parseExtractionLivenessConfig({ extractionLiveness: [] }), /must be a plain object/);
});

// ── evaluateExtractionLiveness: degraded matrix ──────────────────────────────

const ENABLED = { enabled: true, staleWindowMs: WINDOW };
const ancient = new Date(NOW - 10 * WINDOW).toISOString();
const nonEmpty = snapshot({ bufferedSessionCount: 2, pendingTurnCount: 5, oldestTurnTimestamp: ancient });

test("evaluate: disabled is never degraded even with a stale watermark and backlog", () => {
  const status = evaluateExtractionLiveness({
    config: { enabled: false, staleWindowMs: WINDOW },
    lastExtractionAt: ancient,
    snapshot: nonEmpty,
    nowMs: NOW,
  });
  assert.equal(status.degraded, false);
  assert.equal(status.degradedReason, null);
  assert.equal(status.bufferedSessionCount, 2);
});

test("evaluate: empty buffer with an ancient watermark is NOT degraded (nothing to extract, §22)", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: ancient,
    snapshot: snapshot(),
    nowMs: NOW,
  });
  assert.equal(status.degraded, false);
});

test("evaluate: non-empty buffer with an ancient watermark is degraded", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: ancient,
    snapshot: nonEmpty,
    nowMs: NOW,
  });
  assert.equal(status.degraded, true);
  assert.match(status.degradedReason ?? "", /buffered session/);
  assert.equal(status.oldestBufferedTurnAgeMs, 10 * WINDOW);
});

test("evaluate: non-empty buffer with a null watermark (never succeeded) is degraded", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: null,
    snapshot: nonEmpty,
    nowMs: NOW,
  });
  assert.equal(status.degraded, true);
  assert.match(status.degradedReason ?? "", /no successful extraction on record/);
});

test("evaluate: staleness boundary is half-open — exactly staleWindowMs is stale, just under is fresh (§23)", () => {
  const atBoundary = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: new Date(NOW - WINDOW).toISOString(),
    snapshot: nonEmpty,
    nowMs: NOW,
  });
  assert.equal(atBoundary.degraded, true, "age === staleWindowMs is stale");

  const justUnder = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: new Date(NOW - (WINDOW - 1)).toISOString(),
    snapshot: nonEmpty,
    nowMs: NOW,
  });
  assert.equal(justUnder.degraded, false, "age === staleWindowMs - 1 is fresh");
});

test("evaluate: a future (clock-skewed/corrupt) watermark is stale, not fresh — a real backlog stall is not hidden", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: new Date(NOW + 10 * WINDOW).toISOString(),
    snapshot: nonEmpty,
    nowMs: NOW,
  });
  assert.equal(status.degraded, true, "a future watermark must not read as a fresh extraction");
  assert.match(status.degradedReason ?? "", /buffered session/);
});

test("evaluate: an unreadable buffer degrades with a distinct reason, even with a fresh watermark (§22)", () => {
  const fresh = new Date(NOW).toISOString();
  const readFailedSnap = snapshot({ readFailed: true, readError: "ENOENT: buffer.json missing" });
  const status = evaluateExtractionLiveness({ config: ENABLED, lastExtractionAt: fresh, snapshot: readFailedSnap, nowMs: NOW });
  assert.equal(status.degraded, true, "an unreadable buffer is a pipeline fault, not empty");
  assert.match(status.degradedReason ?? "", /unreadable/);
  assert.match(status.degradedReason ?? "", /ENOENT: buffer\.json missing/);

  // Distinct from a genuinely empty buffer: same fresh watermark, no read failure → healthy.
  const empty = evaluateExtractionLiveness({ config: ENABLED, lastExtractionAt: fresh, snapshot: snapshot(), nowMs: NOW });
  assert.equal(empty.degraded, false, "an empty buffer with a fresh watermark stays healthy");

  // The master gate still suppresses degradation when the feature is disabled.
  const disabled = evaluateExtractionLiveness({
    config: { enabled: false, staleWindowMs: WINDOW },
    lastExtractionAt: fresh,
    snapshot: readFailedSnap,
    nowMs: NOW,
  });
  assert.equal(disabled.degraded, false, "disabled gate suppresses even a read-failure degradation");
});

test("evaluate: a warming aggregate watermark remains pending without degrading", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: null,
    snapshot: snapshot({ bufferedSessionCount: 1, pendingTurnCount: 2 }),
    nowMs: NOW,
    watermarkPending: true,
  });
  assert.equal(status.degraded, false);
  assert.equal(status.watermarkPending, true);
});

test("evaluate: warming watermark does not suppress an independent buffer read failure", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: null,
    snapshot: snapshot({ readFailed: true, readError: "buffer unavailable" }),
    nowMs: NOW,
    watermarkPending: true,
  });
  assert.equal(status.degraded, true);
  assert.match(status.degradedReason ?? "", /buffer unavailable/);
});

test("evaluate: an unreadable watermark degrades with a distinct reason, even with an empty buffer (§22)", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: null,
    snapshot: snapshot(),
    nowMs: NOW,
    metaReadFailed: true,
    metaReadError: "EIO: meta.json unreadable",
  });
  assert.equal(status.degraded, true, "an unreadable watermark is a storage fault, not never-extracted");
  assert.match(status.degradedReason ?? "", /watermark unreadable/);
  assert.match(status.degradedReason ?? "", /EIO: meta\.json unreadable/);

  // The three fault classes carry distinct reasons (meta-read vs buffer-read vs never-extracted).
  const bufferFail = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: new Date(NOW).toISOString(),
    snapshot: snapshot({ readFailed: true, readError: "boom" }),
    nowMs: NOW,
  });
  assert.match(bufferFail.degradedReason ?? "", /buffer unreadable/);

  const neverExtracted = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: null,
    snapshot: snapshot({ bufferedSessionCount: 1, pendingTurnCount: 1 }),
    nowMs: NOW,
  });
  assert.match(neverExtracted.degradedReason ?? "", /no successful extraction on record/);

  // A meta-read failure takes precedence over staleness when both would degrade.
  const metaOverStale = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: null,
    snapshot: snapshot({ bufferedSessionCount: 3, pendingTurnCount: 9 }),
    nowMs: NOW,
    metaReadFailed: true,
    metaReadError: "boom",
  });
  assert.match(metaOverStale.degradedReason ?? "", /watermark unreadable/);
});

// ── SmartBuffer.getBufferSnapshot ────────────────────────────────────────────

test("getBufferSnapshot: empty buffer reports zeros and a null oldest", async () => {
  const snap = await bufferFor({ turns: [], lastExtractionAt: null, extractionCount: 0 }).getBufferSnapshot();
  assert.deepEqual(snap, { bufferedSessionCount: 0, pendingTurnCount: 0, oldestTurnTimestamp: null });
});

test("getBufferSnapshot: counts sessions/turns across the entries map and picks the oldest turn", async () => {
  const older = "2026-02-01T00:00:00.000Z";
  const newer = "2026-03-01T00:00:00.000Z";
  const snap = await bufferFor({
    turns: [],
    lastExtractionAt: null,
    extractionCount: 0,
    entries: {
      recent: { turns: [turn(newer)], lastExtractionAt: null, extractionCount: 0 },
      stale: { turns: [turn(older), turn("2026-03-15T00:00:00.000Z")], lastExtractionAt: null, extractionCount: 0 },
    },
  }).getBufferSnapshot();
  assert.equal(snap.bufferedSessionCount, 2);
  assert.equal(snap.pendingTurnCount, 3);
  assert.equal(snap.oldestTurnTimestamp, older);
});

test("getBufferSnapshot: covers the legacy top-level turns array (single session)", async () => {
  const first = "2026-01-10T00:00:00.000Z";
  const snap = await bufferFor({
    turns: [turn(first), turn("2026-01-11T00:00:00.000Z")],
    lastExtractionAt: null,
    extractionCount: 0,
  }).getBufferSnapshot();
  assert.equal(snap.bufferedSessionCount, 1);
  assert.equal(snap.pendingTurnCount, 2);
  assert.equal(snap.oldestTurnTimestamp, first);
});

test("getBufferSnapshot: empty entries are not counted as sessions", async () => {
  const snap = await bufferFor({
    turns: [],
    lastExtractionAt: null,
    extractionCount: 0,
    entries: {
      empty: { turns: [], lastExtractionAt: null, extractionCount: 0 },
      live: { turns: [turn("2026-04-01T00:00:00.000Z")], lastExtractionAt: null, extractionCount: 0 },
    },
  }).getBufferSnapshot();
  assert.equal(snap.bufferedSessionCount, 1);
  assert.equal(snap.pendingTurnCount, 1);
});

test("getBufferSnapshot: counts retained (deferred) turns as pending, not just active (#562)", async () => {
  const snap = await bufferFor({
    turns: [],
    lastExtractionAt: null,
    extractionCount: 0,
    entries: {
      mixed: {
        turns: [turn("2026-04-01T00:00:02.000Z")],
        retainedTurns: [turn("2026-04-01T00:00:00.000Z"), turn("2026-04-01T00:00:01.000Z")],
        lastExtractionAt: null,
        extractionCount: 0,
      },
      retainedOnly: {
        turns: [],
        retainedTurns: [turn("2026-04-01T00:00:03.000Z")],
        lastExtractionAt: null,
        extractionCount: 0,
      },
    },
  }).getBufferSnapshot();
  assert.equal(snap.bufferedSessionCount, 2, "an entry with only retained turns still counts");
  assert.equal(snap.pendingTurnCount, 4, "retained (2 + 1) + active (1) = 4");
  assert.equal(snap.oldestTurnTimestamp, "2026-04-01T00:00:00.000Z", "oldest is the first retained turn");
});

test("evaluate: emits only the aggregate watermark scope", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: null,
    snapshot: snapshot(),
    nowMs: NOW,
  });
  assert.equal(status.watermarkScope, "aggregate");
});

// ── ExtractionLivenessWarnThrottle ───────────────────────────────────────────

test("throttle: warns once per staleness window and again after it elapses; resets on recovery", () => {
  const degraded: ExtractionLivenessStatus = {
    lastExtractionAt: null,
    bufferedSessionCount: 1,
    pendingTurnCount: 1,
    oldestBufferedTurnAgeMs: null,
    degraded: true,
    degradedReason: "stalled",
    watermarkScope: "aggregate",
  };
  const healthy: ExtractionLivenessStatus = { ...degraded, degraded: false, degradedReason: null };
  const t = new ExtractionLivenessWarnThrottle();

  assert.equal(t.maybeWarn(degraded, WINDOW, NOW), true, "first degraded evaluation warns");
  assert.equal(t.maybeWarn(degraded, WINDOW, NOW + WINDOW - 1), false, "same window is throttled");
  assert.equal(t.maybeWarn(degraded, WINDOW, NOW + WINDOW), true, "next window warns again");
  assert.equal(t.maybeWarn(healthy, WINDOW, NOW + WINDOW + 1), false, "healthy never warns");
  assert.equal(t.maybeWarn(degraded, WINDOW, NOW + WINDOW + 2), true, "recovery reset lets a fresh episode warn at once");
});

test("summarizeExtractionLiveness: fails closed for legacy root-store-only storage argument", async () => {
  const storage = {
    readMetadata: async () => ({ lastExtractionAt: "2026-07-29T10:00:00.000Z" }),
  };
  const doctorCheck = await summarizeExtractionLiveness(
    { extractionLiveness: { enabled: true, staleWindowMs: WINDOW } },
    storage,
    undefined,
    NOW,
  );
  assert.equal(doctorCheck.status, "warn");
  assert.ok(doctorCheck.summary.includes("aggregate watermark unavailable"));
});

// ── renderExtractionLivenessStats ────────────────────────────────────────────

test("renderExtractionLivenessStats: emits watermark, backlog, and a degraded verdict", async () => {
  let rootReads = 0;
  const orchestrator = {
    config: { extractionLiveness: { enabled: true, staleWindowMs: WINDOW } },
    storage: {
      loadMeta: async () => {
        rootReads += 1;
        return { extractionCount: 7, lastExtractionAt: ancient, lastConsolidationAt: null };
      },
    },
    buffer: {
      getBufferSnapshot: async (): Promise<ExtractionBufferSnapshot> => ({
        bufferedSessionCount: 2,
        pendingTurnCount: 5,
        oldestTurnTimestamp: ancient,
      }),
    },
  };
  const lines = await renderExtractionLivenessStats(
    orchestrator,
    {
      lastExtractionAt: ancient,
      readFailed: false,
      rootStats: { extractionCount: 7, lastConsolidationAt: null },
    },
    NOW,
  );
  assert.ok(lines.includes("Extractions: 7"), "reports extraction count");
  assert.equal(rootReads, 0, "rendering reuses the aggregate reader's root metadata");
  assert.ok(lines.includes("Buffered sessions: 2 (5 turns pending)"), "reports backlog");
  assert.ok(lines.includes("Extraction watermark scope: aggregate"), "reports the watermark scope");
  assert.ok(
    lines.some((l) => l.startsWith("Extraction liveness: DEGRADED")),
    "reports a degraded verdict when the watermark is stale",
  );
  const warmingLines = await renderExtractionLivenessStats(
    orchestrator,
    { lastExtractionAt: null, readFailed: false, pending: true },
    NOW,
  );
  assert.ok(
    warmingLines.some((line) => line === "Extraction liveness: ok"),
    "cache warming is pending rather than degraded",
  );
});

test("renderExtractionLivenessStats: reports DEGRADED when the buffer read fails (§22)", async () => {
  const orchestrator = {
    config: { extractionLiveness: { enabled: true, staleWindowMs: WINDOW } },
    storage: {
      loadMeta: async () => ({
        extractionCount: 7,
        lastExtractionAt: new Date(NOW).toISOString(),
        lastConsolidationAt: null,
      }),
    },
    buffer: {
      getBufferSnapshot: async (): Promise<ExtractionBufferSnapshot> => {
        throw new Error("buffer file corrupt");
      },
    },
  };
  const lines = await renderExtractionLivenessStats(
    orchestrator,
    { lastExtractionAt: new Date(NOW).toISOString(), readFailed: false },
    NOW,
  );
  const verdict = lines.find((l) => l.startsWith("Extraction liveness:"));
  assert.ok(verdict, "emits a liveness verdict line");
  assert.match(verdict, /DEGRADED/);
  assert.match(verdict, /unreadable/);
  assert.match(verdict, /buffer file corrupt/);
});

test("renderExtractionLivenessStats: reports DEGRADED + unavailable counts when the meta read fails (§22)", async () => {
  const orchestrator = {
    config: { extractionLiveness: { enabled: true, staleWindowMs: WINDOW } },
    storage: {
      loadMeta: async () => {
        throw new Error("meta.json corrupt");
      },
    },
    buffer: {
      // Empty buffer: proves a meta-read failure degrades even with nothing buffered.
      getBufferSnapshot: async (): Promise<ExtractionBufferSnapshot> => ({
        bufferedSessionCount: 0,
        pendingTurnCount: 0,
        oldestTurnTimestamp: null,
      }),
    },
  };
  const lines = await renderExtractionLivenessStats(
    orchestrator,
    { lastExtractionAt: null, readFailed: true, readError: "meta.json corrupt" },
    NOW,
  );
  assert.ok(lines.includes("Extractions: unavailable"), "meta counts read as unavailable, not 0/never");
  const verdict = lines.find((l) => l.startsWith("Extraction liveness:"));
  assert.match(verdict ?? "", /DEGRADED/);
  assert.match(verdict ?? "", /watermark unreadable/);
  assert.match(verdict ?? "", /meta\.json corrupt/);
});

test("resolveExtractionLivenessConfig: absent or partial block defaults to enabled/24h (read-boundary robustness)", () => {
  const DEFAULT = { enabled: true, staleWindowMs: 86_400_000 };
  assert.deepEqual(resolveExtractionLivenessConfig(undefined), DEFAULT, "absent block -> documented default");
  assert.deepEqual(resolveExtractionLivenessConfig({}), DEFAULT, "partial {} -> documented default");
  assert.deepEqual(
    resolveExtractionLivenessConfig({ enabled: false }),
    { enabled: false, staleWindowMs: 86_400_000 },
    "explicit enabled honored; missing window defaults",
  );
  assert.deepEqual(resolveExtractionLivenessConfig({ staleWindowMs: 5000 }), { enabled: true, staleWindowMs: 5000 });
  // A present-but-invalid window (0/fractional) falls back rather than making every backlog instantly stale.
  assert.equal(resolveExtractionLivenessConfig({ staleWindowMs: 0 }).staleWindowMs, 86_400_000);
  assert.equal(resolveExtractionLivenessConfig({ staleWindowMs: 1.9 }).staleWindowMs, 86_400_000);
  assert.equal(resolveExtractionLivenessConfig({ staleWindowMs: "5000" }).staleWindowMs, 5000, 'numeric string "5000" parses');
  assert.equal(resolveExtractionLivenessConfig({ staleWindowMs: "0.5" }).staleWindowMs, 86_400_000, "fractional string falls back");
  // enabled is coerced like parseExtractionLivenessConfig: string opt-outs read as falsy (#2155 review).
  assert.equal(resolveExtractionLivenessConfig({ enabled: "false" }).enabled, false, 'string "false" disables');
  assert.equal(resolveExtractionLivenessConfig({ enabled: "0" }).enabled, false, 'string "0" disables');
  assert.equal(resolveExtractionLivenessConfig({ enabled: "true" }).enabled, true, 'string "true" enables');
});

test("summarizeExtractionLiveness: no throw when the extractionLiveness block is absent or partial (host/legacy config)", async () => {
  // A PluginConfig built directly (host adapter / older persisted config) can omit
  // the block or leave it partial; every liveness surface must return a sane status
  // rather than crash (#2155 review).
  for (const config of [{}, { extractionLiveness: {} }, { extractionLiveness: { enabled: true } }]) {
    const check = await summarizeExtractionLiveness(
      config as never,
      { lastExtractionAt: null, readFailed: false },
    );
    assert.equal(check.key, "extraction_liveness");
    assert.ok(check.status === "ok" || check.status === "warn", `sane status for ${JSON.stringify(config)}`);
    assert.ok(!check.summary.includes("liveness check disabled"), "missing/partial block reads as enabled default");
  }
});

// ── evaluateExtractionLiveness: claimed drain backlog (#3442) ────────────────

const freshTs = new Date(NOW).toISOString();
const emptySnap = snapshot();

test("evaluate: claimed turns older than staleWindowMs degrade even with a fresh watermark", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: freshTs,
    snapshot: emptySnap,
    nowMs: NOW,
    claims: {
      claimedSessions: 2_328,
      claimedPendingTurns: 317_246,
      oldestClaimedTurnAt: new Date(NOW - 10 * WINDOW).toISOString(),
      oldestClaimedAgeBasis: "turn",
      verifiedSidecars: 2_328,
      unverifiedClaims: 422,
      claimsPendingInbox: 7,
      truncated: false,
    },
  });
  assert.equal(status.degraded, true, "claimed backlog stuck past the window is degraded");
  assert.match(status.degradedReason ?? "", /claimed drain backlog/);
  assert.match(status.degradedReason ?? "", /2,?328 claimed session/);
  assert.match(status.degradedReason ?? "", /317,?246 claimed turn/);
  assert.equal(status.claimedSessionCount, 2_328);
  assert.equal(status.claimedPendingTurnCount, 317_246);
  assert.equal(status.oldestClaimedTurnAgeMs, 10 * WINDOW);
  assert.equal(status.claimedBacklogTruncated, false);
  assert.equal(status.oldestClaimedAgeBasis, "turn");
  assert.equal(status.claimedBacklogUnverified, 422);
  assert.equal(status.claimedBacklogPendingInbox, 7);
});

test("evaluate: a claim-mtime lower bound past the window degrades legacy sidecars (all pre-#3442 sidecars)", () => {
  // Live legacy sidecars carry no oldestTurnAt; the reader falls back to the
  // claim body's mtime, a TRUE lower bound on the oldest turn's age (every
  // body mutation is a whole-file rewrite, so mtime >= newest turn >= oldest
  // turn). The degrade rule must fire on it exactly as on a turn timestamp.
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: freshTs,
    snapshot: emptySnap,
    nowMs: NOW,
    claims: {
      claimedSessions: 2_456,
      claimedPendingTurns: 313_000,
      oldestClaimedTurnAt: new Date(NOW - 3 * 86_400_000).toISOString(),
      oldestClaimedAgeBasis: "claim-mtime-lower-bound",
      verifiedSidecars: 2_456,
      unverifiedClaims: 0,
      claimsPendingInbox: 0,
      truncated: false,
    },
  });
  assert.equal(status.degraded, true, "a >=3d-old claim write is at least 3d-old backlog");
  assert.match(status.degradedReason ?? "", /claimed drain backlog/);
  assert.equal(status.oldestClaimedAgeBasis, "claim-mtime-lower-bound");
});

test("evaluate: a fresh claim-mtime lower bound does NOT degrade", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: freshTs,
    snapshot: emptySnap,
    nowMs: NOW,
    claims: {
      claimedSessions: 5,
      claimedPendingTurns: 50,
      oldestClaimedTurnAt: new Date(NOW - (WINDOW - 1)).toISOString(),
      oldestClaimedAgeBasis: "claim-mtime-lower-bound",
      verifiedSidecars: 5,
      unverifiedClaims: 0,
      claimsPendingInbox: 0,
      truncated: false,
    },
  });
  assert.equal(status.degraded, false);
  assert.equal(status.oldestClaimedAgeBasis, "claim-mtime-lower-bound");
});

test("evaluate: claimed backlog within the window does NOT degrade but is still reported", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: freshTs,
    snapshot: emptySnap,
    nowMs: NOW,
    claims: {
      claimedSessions: 3,
      claimedPendingTurns: 12,
      oldestClaimedTurnAt: new Date(NOW - (WINDOW - 1)).toISOString(),
      oldestClaimedAgeBasis: "turn",
      verifiedSidecars: 3,
      unverifiedClaims: 0,
      claimsPendingInbox: 0,
      truncated: false,
    },
  });
  assert.equal(status.degraded, false);
  assert.equal(status.degradedReason, null);
  assert.equal(status.claimedPendingTurnCount, 12);
});

test("evaluate: the claimed-backlog reason appends the LLM failure reason while the extractor is unreachable", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: freshTs,
    snapshot: emptySnap,
    nowMs: NOW,
    claims: {
      claimedSessions: 1,
      claimedPendingTurns: 9,
      oldestClaimedTurnAt: new Date(NOW - 10 * WINDOW).toISOString(),
      oldestClaimedAgeBasis: "turn",
      verifiedSidecars: 1,
      unverifiedClaims: 0,
      claimsPendingInbox: 0,
      truncated: false,
    },
    llmFailureReason: "gateway returned no models",
  });
  assert.equal(status.degraded, true);
  assert.match(status.degradedReason ?? "", /claimed drain backlog/);
  assert.match(status.degradedReason ?? "", /extraction LLM unavailable: gateway returned no models/);
});

test("evaluate: half-open boundary applies to claimed turns too — exactly staleWindowMs is stale (§23)", () => {
  const atBoundary = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: freshTs,
    snapshot: emptySnap,
    nowMs: NOW,
    claims: {
      claimedSessions: 1,
      claimedPendingTurns: 9,
      oldestClaimedTurnAt: new Date(NOW - WINDOW).toISOString(),
      oldestClaimedAgeBasis: "turn",
      verifiedSidecars: 1,
      unverifiedClaims: 0,
      claimsPendingInbox: 0,
      truncated: false,
    },
  });
  assert.equal(atBoundary.degraded, true);

  const justUnder = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: freshTs,
    snapshot: emptySnap,
    nowMs: NOW,
    claims: {
      claimedSessions: 1,
      claimedPendingTurns: 9,
      oldestClaimedTurnAt: new Date(NOW - (WINDOW - 1)).toISOString(),
      oldestClaimedAgeBasis: "turn",
      verifiedSidecars: 1,
      unverifiedClaims: 0,
      claimsPendingInbox: 0,
      truncated: false,
    },
  });
  assert.equal(justUnder.degraded, false);
});

test("evaluate: claimed turns with an unknown oldest timestamp cannot degrade, but count", () => {
  // Legacy sidecars without oldestTurnAt: the stale rule needs an age, so the
  // rule stays inert, while the totals remain visible for operators.
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: freshTs,
    snapshot: emptySnap,
    nowMs: NOW,
    claims: {
      claimedSessions: 5,
      claimedPendingTurns: 50,
      oldestClaimedTurnAt: null,
      oldestClaimedAgeBasis: null,
      verifiedSidecars: 5,
      unverifiedClaims: 0,
      claimsPendingInbox: 0,
      truncated: false,
    },
  });
  assert.equal(status.degraded, false);
  assert.equal(status.claimedSessionCount, 5);
  assert.equal(status.oldestClaimedTurnAgeMs, null);
  assert.equal(status.oldestClaimedAgeBasis, null);
});

test("evaluate: without claims the payload is unchanged (back-compat)", () => {
  const status = evaluateExtractionLiveness({
    config: ENABLED,
    lastExtractionAt: freshTs,
    snapshot: nonEmpty,
    nowMs: NOW,
  });
  assert.equal(status.degraded, false);
  assert.equal(status.claimedSessionCount, undefined);
  assert.equal(status.claimedPendingTurnCount, undefined);
  assert.equal(status.oldestClaimedTurnAgeMs, undefined);
  assert.equal(status.claimedBacklogTruncated, undefined);
  assert.equal(status.oldestClaimedAgeBasis, undefined);
  assert.equal(status.claimedBacklogUnverified, undefined);
  assert.equal(status.claimedBacklogPendingInbox, undefined);
});

test("evaluate: the disabled gate suppresses claimed-backlog degradation", () => {
  const status = evaluateExtractionLiveness({
    config: { enabled: false, staleWindowMs: WINDOW },
    lastExtractionAt: freshTs,
    snapshot: emptySnap,
    nowMs: NOW,
    claims: {
      claimedSessions: 1,
      claimedPendingTurns: 9,
      oldestClaimedTurnAt: new Date(NOW - 10 * WINDOW).toISOString(),
      oldestClaimedAgeBasis: "turn",
      verifiedSidecars: 1,
      unverifiedClaims: 0,
      claimsPendingInbox: 0,
      truncated: false,
    },
  });
  assert.equal(status.degraded, false);
  assert.equal(status.claimedPendingTurnCount, 9);
  assert.equal(status.oldestClaimedAgeBasis, "turn");
});

test("renderExtractionLivenessStats: scopes the provider outage to the owning plugin instance", async () => {
  resetExtractionLlmHealthForTests();
  try {
    const freshWatermark = {
      lastExtractionAt: new Date(NOW - 1).toISOString(),
      readFailed: false,
      rootStats: { extractionCount: 3, lastConsolidationAt: null },
    };
    const snapshotSource = {
      getBufferSnapshot: async (): Promise<ExtractionBufferSnapshot> => ({
        bufferedSessionCount: 1,
        pendingTurnCount: 2,
        oldestTurnTimestamp: new Date(NOW - 1).toISOString(),
      }),
    };
    const makeOrchestrator = (serviceId: string) => ({
      config: { extractionLiveness: { enabled: true, staleWindowMs: WINDOW } },
      serviceId,
      buffer: snapshotSource,
    });

    // The failing instance's outage must not leak into the sibling instance's stats.
    recordExtractionLlmFailure("gateway returned no models", NOW - 2, "openclaw-engram");
    const healthyLines = await renderExtractionLivenessStats(
      makeOrchestrator("openclaw-remnic"),
      freshWatermark,
      NOW,
    );
    assert.ok(
      healthyLines.some((line) => line === "Extraction liveness: ok"),
      "sibling instance stays ok while the other plugin's extractor is down",
    );

    // The owning instance's stats carry the same outage health/doctor report.
    const degradedLines = await renderExtractionLivenessStats(
      makeOrchestrator("openclaw-engram"),
      freshWatermark,
      NOW,
    );
    assert.ok(
      degradedLines.some((l) => l.startsWith("Extraction liveness: DEGRADED")),
      "stats reports degraded for the failing instance instead of a healthy-looking verdict",
    );
    assert.ok(
      degradedLines.some((l) => l.includes("gateway returned no models")),
      "stats names the provider failure reason",
    );
  } finally {
    resetExtractionLlmHealthForTests();
  }
});
