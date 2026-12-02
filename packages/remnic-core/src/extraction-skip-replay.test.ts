// COS-825: replay-log readback — parse skip records and recover turns from
// the transcript store for re-ingestion.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  parseSkipLogLine,
  recoverSkippedTurns,
  type ExtractionSkipRecord,
} from "./extraction-skip-replay.js";

function record(overrides: Partial<ExtractionSkipRecord> = {}): ExtractionSkipRecord {
  return {
    sessionKey: "pi:s1",
    turnIndex: 1,
    timestamp: "2026-11-19T00:00:00.000Z",
    role: "assistant",
    charLength: 6,
    transcriptPath: "/tmp/transcript.jsonl",
    bufferPath: "/tmp/buffer.json",
    skippedAt: "2026-11-19T00:05:00.000Z",
    reason: "oversize",
    oversizeMaxChars: 100,
    ...overrides,
  };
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

test("skip replay: recovers the exact turn content from its transcript file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const transcriptPath = path.join(dir, "2026-11-19.jsonl");
    const lines = [
      { role: "user", content: "kept turn", timestamp: "2026-11-19T00:00:00.000Z", sessionKey: "pi:s1" },
      { role: "assistant", content: "hugest", timestamp: "2026-11-19T00:00:00.000Z", sessionKey: "pi:s1" },
      { role: "assistant", content: "other session", timestamp: "2026-11-19T00:00:00.000Z", sessionKey: "pi:s2" },
    ];
    await writeFile(transcriptPath, lines.map((line) => JSON.stringify(line)).join("\n"), "utf-8");

    const { turns, unresolved } = await recoverSkippedTurns([
      record({ transcriptPath, charLength: 6 }),
    ]);

    assert.equal(unresolved.length, 0);
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.content, "hugest");
    assert.equal(turns[0]?.role, "assistant");
    assert.equal(turns[0]?.sessionKey, "pi:s1");
    assert.equal(turns[0]?.sourceValidAt, "2026-11-19T00:00:00.000Z");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skip replay: a missing or mismatched transcript line is reported unresolved, not dropped", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-skip-replay-"));
  try {
    const transcriptPath = path.join(dir, "2026-11-19.jsonl");
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeFile(
      transcriptPath,
      JSON.stringify({ role: "assistant", content: "changed length!", timestamp: "2026-11-19T00:00:00.000Z", sessionKey: "pi:s1" }),
      "utf-8",
    );

    const recovered = await recoverSkippedTurns([
      record({ transcriptPath, charLength: 6 }),
      record({ transcriptPath: path.join(dir, "gone.jsonl"), charLength: 6 }),
    ]);

    assert.equal(recovered.turns.length, 0);
    assert.equal(recovered.unresolved.length, 2, "both reported for operator action");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
