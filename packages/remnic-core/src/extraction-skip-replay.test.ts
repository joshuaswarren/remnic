// COS-825: replay-log readback — parse skip records and recover turns from
// the transcript store for re-ingestion. Matching uses the transcript line's
// dedupe fingerprint (sessionKey\0role\0content), never the capture
// timestamp: the transcript persister stamps its own append time.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { observeTranscriptFingerprint } from "./access-observe-transcript.js";
import { type ExtractionSkipRecord, parseSkipLogLine, recoverSkippedTurns } from "./extraction-skip-replay.js";

const TRANSCRIPT_SESSION = "pi:s1";

function record(overrides: Partial<ExtractionSkipRecord> = {}): ExtractionSkipRecord {
  return {
    sessionKey: TRANSCRIPT_SESSION,
    turnIndex: 1,
    timestamp: "2026-11-19T00:00:00.000Z",
    role: "assistant",
    charLength: 6,
    transcriptPath: "/tmp/transcript.jsonl",
    bufferPath: "/tmp/buffer.json",
    skippedAt: "2026-11-19T00:05:00.000Z",
    reason: "oversize",
    oversizeMaxChars: 100,
    contentFingerprint: observeTranscriptFingerprint(TRANSCRIPT_SESSION, "assistant", "hugest"),
    ...overrides,
  };
}

async function writeTranscript(dir: string, content = "hugest"): Promise<string> {
  const transcriptPath = path.join(dir, "2026-11-19.jsonl");
  await writeFile(
    transcriptPath,
    JSON.stringify({
      role: "assistant",
      content,
      timestamp: "2026-11-19T00:07:31.000Z",
      sessionKey: TRANSCRIPT_SESSION,
    }),
    "utf-8"
  );
  return transcriptPath;
}

test("skip replay: parser accepts a well-formed record and rejects malformed lines", () => {
  const good = parseSkipLogLine(JSON.stringify(record()));
  assert.ok(good !== null);
  assert.equal(good.sessionKey, "pi:s1");
  assert.equal(parseSkipLogLine(""), null);
  assert.equal(parseSkipLogLine("   "), null);
  assert.equal(parseSkipLogLine("{not json"), null);
  assert.equal(parseSkipLogLine(JSON.stringify({ sessionKey: "x" })), null);
});

test("skip replay: recovers the exact turn content via the transcript fingerprint", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const transcriptPath = path.join(dir, "2026-11-19.jsonl");
    // The persister stamps its own append time and a random turnId; the
    // fingerprint (sessionKey\0role\0content) is the stable identity.
    const lines = [
      {
        role: "user",
        content: "kept turn",
        timestamp: "2026-11-19T00:00:00.000Z",
        sessionKey: TRANSCRIPT_SESSION,
        turnId: "t-kept",
      },
      {
        role: "assistant",
        content: "hugest",
        timestamp: "2026-11-19T00:07:31.000Z",
        sessionKey: TRANSCRIPT_SESSION,
        turnId: "t-huge",
      },
      {
        role: "assistant",
        content: "other session",
        timestamp: "2026-11-19T00:00:00.000Z",
        sessionKey: "pi:s2",
        turnId: "t-other",
      },
    ];
    await writeFile(transcriptPath, lines.map((line) => JSON.stringify(line)).join("\n"), "utf-8");

    const { recovered, unresolved } = await recoverSkippedTurns([record({ transcriptPath })]);

    assert.equal(unresolved.length, 0);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.turn.content, "hugest");
    assert.equal(recovered[0]?.turn.role, "assistant");
    assert.equal(recovered[0]?.turn.sessionKey, TRANSCRIPT_SESSION);
    assert.equal(recovered[0]?.record.writeNamespace, undefined);
    // The replayed turn re-enters under the skip log's session identity.
    assert.equal(recovered[0]?.turn.sourceValidAt, "2026-11-19T00:00:00.000Z");
    // Recovered turns are prior accepted captures being REPLAYED: current
    // policy re-authorization runs WITHOUT the live-buffer intersection
    // (the turn was excluded from admission), with the capture-time coding
    // context and scope-profile identity restored (review).
    assert.equal(recovered[0]?.turn.replayCapture, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skip replay: records already marked replayed are skipped on retry", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const transcriptPath = path.join(dir, "2026-11-19.jsonl");
    await writeFile(
      transcriptPath,
      JSON.stringify({
        role: "assistant",
        content: "hugest",
        timestamp: "2026-11-19T00:00:00.000Z",
        sessionKey: TRANSCRIPT_SESSION,
      }),
      "utf-8"
    );
    const fp = observeTranscriptFingerprint(TRANSCRIPT_SESSION, "assistant", "hugest");
    const { recovered, alreadyReplayed, unresolved } = await recoverSkippedTurns([
      record({ transcriptPath, contentFingerprint: fp }),
      record({ transcriptPath, reason: "replayed", contentFingerprint: fp }),
      record({ transcriptPath, reason: "oversize", contentFingerprint: fp }),
    ]);
    assert.equal(recovered.length, 0, "a retry must not re-extract already-replayed turns");
    // All three records share the fingerprint the marker declares replayed.
    assert.equal(alreadyReplayed.length, 3);
    assert.equal(unresolved.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skip replay: a missing, changed, or fingerprint-less record is reported unresolved, not dropped", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const transcriptPath = path.join(dir, "2026-11-19.jsonl");
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeFile(
      transcriptPath,
      JSON.stringify({
        role: "assistant",
        content: "changed length!",
        timestamp: "2026-11-19T00:00:00.000Z",
        sessionKey: TRANSCRIPT_SESSION,
      }),
      "utf-8"
    );

    const recovered = await recoverSkippedTurns([
      record({ transcriptPath, charLength: 6 }),
      record({ transcriptPath: path.join(dir, "gone.jsonl") }),
      record({ transcriptPath, contentFingerprint: undefined }),
    ]);

    assert.equal(recovered.recovered.length, 0);
    assert.equal(recovered.unresolved.length, 3, "all three reported for operator action");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skip replay: a changed line keeps its record unresolved while an identical twin matches", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const transcriptPath = path.join(dir, "2026-11-19.jsonl");
    const lines = [
      { role: "assistant", content: "hugest", timestamp: "2026-11-19T00:07:31.000Z", sessionKey: TRANSCRIPT_SESSION },
      {
        role: "assistant",
        content: "edited afterward",
        timestamp: "2026-11-19T00:08:00.000Z",
        sessionKey: TRANSCRIPT_SESSION,
      },
    ];
    await writeFile(transcriptPath, lines.map((line) => JSON.stringify(line)).join("\n"), "utf-8");

    const { recovered, unresolved } = await recoverSkippedTurns([
      record({ transcriptPath }),
      record({
        transcriptPath,
        contentFingerprint: observeTranscriptFingerprint(TRANSCRIPT_SESSION, "assistant", "edited afterward"),
      }),
    ]);

    assert.equal(unresolved.length, 0);
    assert.deepEqual(
      recovered.map((entry) => entry.turn.content),
      ["hugest", "edited afterward"]
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skip replay: identical content from two principals recovers BOTH records", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const transcriptPath = await writeTranscript(dir);
    // Same session/role/content => same fingerprint; only the principal pin
    // differs. Content-only dedupe silently dropped the second principal's
    // record, leaving its turn excluded from extraction with no recovery.
    const { recovered, unresolved } = await recoverSkippedTurns([
      record({ transcriptPath, principalOverride: "alice" }),
      record({ transcriptPath, principalOverride: "bob" }),
    ]);
    assert.equal(unresolved.length, 0);
    assert.equal(recovered.length, 2, "each principal's record recovers its own turn");
    assert.deepEqual(
      recovered.map((r) => r.record.principalOverride),
      ["alice", "bob"]
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skip replay: a pinned completion marker only clears its own principal", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const transcriptPath = await writeTranscript(dir);
    const fingerprint = observeTranscriptFingerprint(TRANSCRIPT_SESSION, "assistant", "hugest");
    const { recovered, alreadyReplayed } = await recoverSkippedTurns([
      record({ transcriptPath, principalOverride: "alice" }),
      record({ transcriptPath, reason: "replayed", contentFingerprint: fingerprint, principalOverride: "alice" }),
      record({ transcriptPath, principalOverride: "bob" }),
    ]);
    // alreadyReplayed holds alice's record AND her marker; bob's identical
    // record must be recovered, not cleared.
    assert.deepEqual(
      alreadyReplayed.map((r) => r.principalOverride),
      ["alice", "alice"]
    );
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.record.principalOverride, "bob");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skip replay: an unpinned legacy marker still clears an unpinned record", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const transcriptPath = await writeTranscript(dir);
    const fingerprint = observeTranscriptFingerprint(TRANSCRIPT_SESSION, "assistant", "hugest");
    const { alreadyReplayed } = await recoverSkippedTurns([
      record({ transcriptPath }),
      record({ transcriptPath, reason: "replayed", contentFingerprint: fingerprint }),
    ]);
    assert.equal(alreadyReplayed.length, 2, "legacy marker (no pins) keeps clearing legacy records");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skip replay: recovered turn keeps the connector provenance", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const transcriptPath = await writeTranscript(dir);
    const { recovered, unresolved } = await recoverSkippedTurns([record({ transcriptPath, sourceConnector: "pi" })]);
    assert.equal(unresolved.length, 0);
    assert.equal(recovered[0]?.turn.sourceConnector, "pi", "replay must not downgrade connector-origin turns");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skip replay: a record written after UTC midnight finds the previous day's transcript file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    // Transcript line appended 23:59:59 UTC (writes into the OLD day's file);
    // the skip log was written just after midnight and names the NEW day.
    const transcriptPath = path.join(dir, "2026-11-20.jsonl");
    await writeFile(
      transcriptPath,
      JSON.stringify({
        role: "assistant",
        content: "hugest",
        timestamp: "2026-11-19T23:59:59.000Z",
        sessionKey: TRANSCRIPT_SESSION,
      }),
      "utf-8"
    );
    const { recovered, unresolved } = await recoverSkippedTurns([
      record({ transcriptPath: path.join(dir, "2026-11-21.jsonl") }),
    ]);
    assert.equal(unresolved.length, 0, "the previous day's file is consulted");
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.turn.content, "hugest");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skip replay: recovered turns carry the pinned namespace for re-authorization", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const transcriptPath = await writeTranscript(dir);
    const { recovered } = await recoverSkippedTurns([record({ transcriptPath, writeNamespace: "ns-work" })]);
    assert.equal(recovered[0]?.turn.writeNamespaceOverride, "ns-work", "the re-auth must see the pinned destination");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skip replay: a damaged transcript date reports unresolved instead of aborting", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const good = await writeTranscript(dir);
    const { recovered, unresolved } = await recoverSkippedTurns([
      record({ transcriptPath: good }),
      // A malformed month passes the record schema; previousDayPath must not
      // throw on it — the record stays unresolved like any missing copy.
      record({ transcriptPath: path.join(dir, "2026-13-01.jsonl"), contentFingerprint: "d".repeat(64) }),
    ]);
    assert.equal(recovered.length, 1);
    assert.equal(unresolved.length, 1, "the damaged record is reported, not fatal");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
