// COS-825: oversize observe-turn extraction skip — decision rule and durable
// replay log. Skipped turns stay in the transcript store; only LLM extraction
// is skipped, and every skip is recorded for later replay.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "./config.js";
import {
  isOversizeTurnSkipped,
  oversizeSkipLogPath,
  recordSkippedOversizeTurns,
  sampleUnit,
  type SkipLogEntry,
} from "./extraction-oversize-skip.js";
import type { BufferTurn, PluginConfig } from "./types.js";

function turn(content: string, overrides: Partial<BufferTurn> = {}): BufferTurn {
  return { role: "assistant", content, timestamp: "2026-11-19T00:00:00.000Z", ...overrides };
}

/** Override bag for parseConfig probes in the oversize-skip scenarios. */
interface ConfigOverrides {
  extractionOversizeSkipEnabled?: boolean;
  extractionOversizeMaxChars?: number;
  extractionOversizeSampleRate?: number;
}

function skipOn(overrides: ConfigOverrides = {}): PluginConfig {
  return parseConfig({
    memoryDir: "/tmp/remnic-oversize-test",
    extractionOversizeSkipEnabled: true,
    extractionOversizeMaxChars: 100,
    ...overrides,
  });
}

test("oversize skip: default config never skips (flag off)", () => {
  const config = parseConfig({ memoryDir: "/tmp/remnic-oversize-test" });
  const huge = turn("x".repeat(1000));
  assert.equal(isOversizeTurnSkipped(config, "pi:s1", huge), false);
});

test("oversize skip: turns at or under the char cap are kept", () => {
  const config = skipOn();
  assert.equal(isOversizeTurnSkipped(config, "pi:s1", turn("x".repeat(100))), false);
  assert.equal(isOversizeTurnSkipped(config, "pi:s1", turn("x".repeat(50))), false);
});

test("oversize skip: oversized turns skip with sample rate 0", () => {
  const config = skipOn({ extractionOversizeSampleRate: 0 });
  assert.equal(isOversizeTurnSkipped(config, "pi:s1", turn("x".repeat(101))), true);
});

test("oversize skip: sample rate 1 keeps every oversized turn", () => {
  const config = skipOn({ extractionOversizeSampleRate: 1 });
  assert.equal(isOversizeTurnSkipped(config, "pi:s1", turn("x".repeat(101))), false);
  assert.equal(isOversizeTurnSkipped(config, "pi:s2", turn("y".repeat(200))), false);
});

test("oversize skip: sampling is deterministic per turn identity", () => {
  const config = skipOn({ extractionOversizeSampleRate: 0.5 });
  const big = turn("x".repeat(1000));
  const first = isOversizeTurnSkipped(config, "pi:s1", big);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(isOversizeTurnSkipped(config, "pi:s1", big), first, "same turn must decide the same way every time");
  }
});

test("oversize skip: sampleUnit is stable and in [0, 1)", () => {
  assert.equal(sampleUnit("fixed-key"), sampleUnit("fixed-key"));
  assert.notEqual(sampleUnit("a"), sampleUnit("b"));
  for (const key of ["a", "pi:s1:2026-11-19T00:00:00.000Z:user:3", "zzz"]) {
    const unit = sampleUnit(key);
    assert.ok(unit >= 0 && unit < 1, `sampleUnit(${key}) in [0,1), got ${unit}`);
  }
});

test("oversize skip: replay log records required fields for later replay", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-oversize-log-"));
  const today = new Date().toISOString().slice(0, 10);
  try {
    const config = skipOn();
    const big = turn("x".repeat(1000));
    const { dir, count } = await recordSkippedOversizeTurns(memoryDir, config, [
      {
        bufferKey: "pi:s1",
        turn: big,
        index: 1,
        writeNamespace: "ns-work",
        transcriptSessionKey: "ns-work:pi:s1",
        contentFingerprint: "abc123",
      },
    ]);
    assert.equal(count, 1);
    const raw = await readFile(oversizeSkipLogPath(memoryDir, today), "utf-8");
    // SAFETY: the writer emits exactly one JSON object per line; the assertions below pin its fields.
    const entry = JSON.parse(raw.trim()) as SkipLogEntry;

    assert.equal(entry.sessionKey, "pi:s1");
    assert.equal(entry.turnIndex, 1);
    assert.equal(entry.timestamp, "2026-11-19T00:00:00.000Z");
    assert.equal(entry.role, "assistant");
    assert.equal(entry.charLength, 1000);
    assert.equal(entry.reason, "oversize");
    assert.equal(entry.oversizeMaxChars, 100);
    assert.equal(entry.writeNamespace, "ns-work");
    assert.equal(entry.transcriptSessionKey, "ns-work:pi:s1");
    assert.equal(entry.contentFingerprint, "abc123");
    assert.ok(entry.skippedAt !== undefined && entry.skippedAt.length > 0);
    assert.ok(entry.transcriptPath !== undefined && entry.transcriptPath.startsWith(memoryDir));
    assert.ok(String(entry.transcriptPath).includes("transcripts"));
    assert.ok(String(entry.transcriptPath).endsWith(`${today}.jsonl`));
    assert.ok(entry.bufferPath !== undefined && entry.bufferPath.startsWith(memoryDir));
    assert.ok(String(entry.bufferPath).includes(path.join("state", "buffer")));
    assert.equal(dir, path.join(memoryDir, "state", "extraction-skipped"));
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("oversize skip: replay log appends across calls and groups by turn date", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-oversize-log-"));
  const today = new Date().toISOString().slice(0, 10);
  try {
    const config = skipOn();
    const first = turn("x".repeat(1000));
    const nextDay = turn("y".repeat(1000), {
      timestamp: "2026-11-20T05:00:00.000Z",
    });
    await recordSkippedOversizeTurns(memoryDir, config, [
      { bufferKey: "pi:s1", turn: first, index: 0 },
    ]);
    await recordSkippedOversizeTurns(memoryDir, config, [
      { bufferKey: "pi:s1", turn: nextDay, index: 1 },
    ]);

    const dayOne = await readFile(oversizeSkipLogPath(memoryDir, today), "utf-8");
    // Persist-date partitioning: both records land in today's file (the
    // durable transcript copy is written when the observe call lands).
    assert.equal(dayOne.trim().split("\n").length, 2);
    // SAFETY: single-line JSONL written by the writer this test exercises; the
    // second line is the second record with its own timestamp.
    assert.equal((JSON.parse(dayOne.trim().split("\n")[1]) as SkipLogEntry).timestamp, "2026-11-20T05:00:00.000Z");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("oversize skip: no records means no log write", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-oversize-log-"));
  const today = new Date().toISOString().slice(0, 10);
  try {
    const config = skipOn();
    const { count } = await recordSkippedOversizeTurns(memoryDir, config, []);
    assert.equal(count, 0);
    await assert.rejects(
      readFile(oversizeSkipLogPath(memoryDir, today), "utf-8"),
      /ENOENT/,
    );
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("oversize skip: same-process retry inside the window does not double-log", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-oversize-log-"));
  const today = new Date().toISOString().slice(0, 10);
  try {
    const config = skipOn();
    const big = turn("x".repeat(1000));
    const first = await recordSkippedOversizeTurns(memoryDir, config, [
      { bufferKey: "pi:s1", turn: big, index: 0, contentFingerprint: "retry-fp" },
    ]);
    const second = await recordSkippedOversizeTurns(memoryDir, config, [
      { bufferKey: "pi:s1", turn: big, index: 0, contentFingerprint: "retry-fp" },
    ]);
    assert.equal(first.count, 1);
    assert.equal(second.count, 0, "codex round 2: the retry window suppresses the duplicate line");
    const raw = await readFile(oversizeSkipLogPath(memoryDir, today), "utf-8");
    assert.equal(raw.trim().split("\n").length, 1);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("oversize skip: identical fingerprints in different stores both log (per-store retry window)", async () => {
  const dirA = await mkdtemp(path.join(os.tmpdir(), "remnic-oversize-log-a-"));
  const dirB = await mkdtemp(path.join(os.tmpdir(), "remnic-oversize-log-b-"));
  const today = new Date().toISOString().slice(0, 10);
  try {
    const config = skipOn();
    const big = turn("x".repeat(1000));
    const first = await recordSkippedOversizeTurns(dirA, config, [
      { bufferKey: "pi:s1", turn: big, index: 0, contentFingerprint: "shared-fp" },
    ]);
    const second = await recordSkippedOversizeTurns(dirB, config, [
      { bufferKey: "pi:s1", turn: big, index: 0, contentFingerprint: "shared-fp" },
    ]);
    assert.equal(first.count, 1);
    assert.equal(second.count, 1, "coderabbit Major: a different destination store suppresses independently");
    const today = new Date().toISOString().slice(0, 10);
    assert.ok(await readFile(oversizeSkipLogPath(dirA, today), "utf-8").then(() => true, () => false));
    assert.ok(await readFile(oversizeSkipLogPath(dirB, today), "utf-8").then(() => true, () => false));
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test("oversize skip: log line omits unset namespace/principal pins", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-oversize-log-"));
  const today = new Date().toISOString().slice(0, 10);
  try {
    const config = skipOn();
    await recordSkippedOversizeTurns(memoryDir, config, [
      { bufferKey: "pi:s1", turn: turn("x".repeat(1000)), index: 0 },
    ]);
    // SAFETY: single-line JSONL written by this test one step above.
    const entry = JSON.parse(
      await readFile(oversizeSkipLogPath(memoryDir, today), "utf-8"),
    ) as SkipLogEntry;
    assert.ok(!("writeNamespace" in entry));
    assert.ok(!("principalOverride" in entry));
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("oversize skip: identical fingerprints with different principals both log in the retry window", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-oversize-pins-"));
  const today = new Date().toISOString().slice(0, 10);
  try {
    const config = skipOn();
    const big = turn("x".repeat(1000));
    // Same session/role/content => same fingerprint; only the principal pin
    // differs. The retry window must not suppress the second principal's
    // record — its turn is still excluded from admission and the replayer
    // would never find it (review).
    const outcome = await recordSkippedOversizeTurns(memoryDir, config, [
      {
        bufferKey: "pi:s1",
        turn: big,
        index: 0,
        writeNamespace: "ns-work",
        principalOverride: "alice",
        transcriptSessionKey: "ns-work:pi:s1",
        contentFingerprint: "f".repeat(64),
      },
      {
        bufferKey: "pi:s1",
        turn: big,
        index: 1,
        writeNamespace: "ns-work",
        principalOverride: "bob",
        transcriptSessionKey: "ns-work:pi:s1",
        contentFingerprint: "f".repeat(64),
      },
    ]);
    assert.equal(outcome.count, 2, "both principals' records are logged");
    const raw = await readFile(oversizeSkipLogPath(memoryDir, today), "utf-8");
    // SAFETY: the writer emits one JSON object per line; the assertion only reads the pin field.
    const pins = raw.trim().split("\n").map((line) => (JSON.parse(line) as SkipLogEntry).principalOverride);
    assert.deepEqual(pins, ["alice", "bob"]);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("oversize skip: the retry window keeps per-principal entries across calls", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-oversize-window-"));
  const today = new Date().toISOString().slice(0, 10);
  try {
    const config = skipOn();
    const big = turn("x".repeat(1000));
    const record = (principal: string, index: number) => ({
      bufferKey: "pi:s1",
      turn: big,
      index,
      writeNamespace: "ns-work",
      principalOverride: principal,
      transcriptSessionKey: "ns-work:pi:s1",
      contentFingerprint: "e".repeat(64),
    });
    await recordSkippedOversizeTurns(memoryDir, config, [record("alice", 0)]);
    await recordSkippedOversizeTurns(memoryDir, config, [record("bob", 0)]);
    const raw = await readFile(oversizeSkipLogPath(memoryDir, today), "utf-8");
    // SAFETY: the writer emits one JSON object per line; the assertion only reads the pin field.
    const pins = raw.trim().split("\n").map((line) => (JSON.parse(line) as SkipLogEntry).principalOverride);
    assert.deepEqual(pins, ["alice", "bob"], "the second call's identical fingerprint must still log");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("oversize skip: sampling is stable across observe retries with fresh timestamps", () => {
  const config = skipOn({ extractionOversizeSampleRate: 0.5 });
  const t1 = { ...turn("x".repeat(101)), timestamp: "2026-11-19T00:00:00.000Z" };
  const t2 = { ...turn("x".repeat(101)), timestamp: "2026-11-20T12:34:56.000Z" };
  assert.equal(
    isOversizeTurnSkipped(config, "pi:s1", t1),
    isOversizeTurnSkipped(config, "pi:s1", t2),
    "a retried payload re-stamps the timestamp; sampling must not flip",
  );
});
