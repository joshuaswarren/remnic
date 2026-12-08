// COS-825: hourly summary cadence — the summarizer window must honor
// `hourlySummaryIntervalHours` and cover the WHOLE interval, not just the
// trailing hour. Window shape (documented contract):
//   start = floorToHour(now - intervalHours)   end = start + intervalHours
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { floorToHourInTz } from "./summarizer.js";
import { parseConfig } from "./config.js";
import type { LocalLlmChatCompletionOptions } from "./local-llm-helpers.js";
import type { LocalLlmClient } from "./local-llm.js";
import { initLogger, resetLogger } from "./logger.js";
import { sessionStoragePaths } from "./session-identity.js";
import { HourlySummarizer } from "./summarizer.js";
import type { TranscriptEntry } from "./types.js";

interface SummaryCall {
  conversation: string;
  options: LocalLlmChatCompletionOptions;
}

function createConfig(memoryDir: string, intervalHours?: number) {
  const config = parseConfig({
    openaiApiKey: "sk-test",
    memoryDir,
    workspaceDir: path.join(memoryDir, "workspace"),
    localLlmEnabled: true,
    localLlmModel: "test-local-model",
    localLlmUrl: "http://127.0.0.1:9",
    localLlmTimeoutMs: 600_000,
    localLlmRetry5xxCount: 1,
    localLlmRetryBackoffMs: 30_000,
    hourlySummariesEnabled: true,
    debug: false,
  });
  if (intervalHours !== undefined) config.hourlySummaryIntervalHours = intervalHours;
  return config;
}

function quietLogger(): void {
  initLogger({ info() {}, warn() {}, error() {}, debug() {} }, false);
}

function windowBounds(nowMs: number, intervalHours: number) {
  // Mirror production: the window start is floored in the schedule's
  // fixed-offset zone, not host-local (review — the host floor diverged on
  // non-whole-hour-offset hosts like Asia/Kathmandu).
  const start = new Date(floorToHourInTz(nowMs - intervalHours * 3_600_000, "Etc/GMT+6"));
  return { start, end: new Date(start.getTime() + intervalHours * 3_600_000) };
}

// Review: fixture windows are computed from Date.now() but runHourly() reads
// the clock again — crossing an hour boundary between the two made these
// tests flaky against correct production code. Freeze one clock per test and
// always restore it.
function freezeClock(atMs: number): () => void {
  const realNow = Date.now;
  Date.now = () => atMs;
  return () => {
    Date.now = realNow;
  };
}

async function stageTranscript(memoryDir: string, sessionKey: string, entries: TranscriptEntry[]): Promise<void> {
  const paths = sessionStoragePaths(sessionKey);
  const transcriptFile = path.join(memoryDir, "transcripts", paths.dir, "2026-12-02.jsonl");
  await mkdir(path.dirname(transcriptFile), { recursive: true });
  await writeFile(transcriptFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf-8");
}

async function withSummarizer(
  memoryDir: string,
  intervalHours: number | undefined
): Promise<{ summarizer: HourlySummarizer; calls: SummaryCall[] }> {
  const calls: SummaryCall[] = [];
  const localLlmStub: Pick<LocalLlmClient, "chatCompletion"> = {
    chatCompletion: async (
      messages: Array<{ role: string; content: string }>,
      options: LocalLlmChatCompletionOptions
    ) => {
      calls.push({ conversation: String(messages[1]?.content ?? ""), options });
      return { content: '{"bullets":["ok"]}' };
    },
  };
  const summarizer = new HourlySummarizer(
    createConfig(memoryDir, intervalHours),
    undefined,
    undefined,
    undefined,
    undefined,
    { localLlm: localLlmStub }
  );
  return { summarizer, calls };
}

async function withTempDir(run: (memoryDir: string) => Promise<void>): Promise<void> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-summary-cadence-"));
  try {
    await run(memoryDir);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}

const SESSION = "sess-summary-cadence";

test("floorToHourInTz: sub-minute remainders do not leak into the floored instant", () => {
  // codex review: a run at :05:24 must floor to :00:00 — the tz offset math
  // used to absorb the 24-second remainder and return 10:00:24.
  assert.equal(
    floorToHourInTz(Date.parse("2026-12-08T10:05:24.000Z"), "Etc/GMT+6"),
    Date.parse("2026-12-08T10:00:00.000Z"),
  );
  assert.equal(
    floorToHourInTz(Date.parse("2026-12-08T10:00:00.000Z"), "Etc/GMT+6"),
    Date.parse("2026-12-08T10:00:00.000Z"),
  );
  // Non-zero milliseconds must not leak into the floored instant (wFC).
  assert.equal(
    floorToHourInTz(Date.parse("2026-12-08T10:05:24.500Z"), "Etc/GMT+6"),
    Date.parse("2026-12-08T10:00:00.000Z"),
  );
  assert.equal(
    floorToHourInTz(Date.parse("2026-12-08T10:59:59.999Z"), "Etc/GMT+6"),
    Date.parse("2026-12-08T10:00:00.000Z"),
  );
});

test("hourly summary cadence: a 4h interval covers the whole 4h window", async () => {
  quietLogger();
  const restoreClock = freezeClock(Date.now());
  try {
    await withTempDir(async (memoryDir) => {
      const { start, end } = windowBounds(Date.now(), 4);
      const entries: TranscriptEntry[] = [
        {
          role: "user",
          content: "INSIDE-EARLY cadence window entry",
          timestamp: new Date(start.getTime() + 5 * 60_000).toISOString(),
          sessionKey: SESSION,
          turnId: "t1",
        },
        {
          role: "user",
          content: "INSIDE-LATE cadence window entry",
          timestamp: new Date(end.getTime() - 5 * 60_000).toISOString(),
          sessionKey: SESSION,
          turnId: "t2",
        },
        {
          role: "user",
          content: "OUTSIDE-EARLY cadence window entry",
          timestamp: new Date(start.getTime() - 5 * 60_000).toISOString(),
          sessionKey: SESSION,
          turnId: "t3",
        },
      ];
      await stageTranscript(memoryDir, SESSION, entries);

      const { summarizer, calls } = await withSummarizer(memoryDir, 4);
      const stats = await summarizer.runHourly();

      assert.equal(stats.summariesWritten, 1, "exactly one summary for the window");
      assert.equal(calls.length, 1, "one LLM call covering the window");
      assert.ok(calls[0]?.conversation.includes("INSIDE-EARLY"), "window start coverage");
      assert.ok(calls[0]?.conversation.includes("INSIDE-LATE"), "window end coverage");
      assert.ok(!calls[0]?.conversation.includes("OUTSIDE-EARLY"), "pre-window entries excluded");
      assert.equal((calls[0]?.conversation.match(/\[user\] /g) ?? []).length, 2, "both in-window turns summarized");
    });
  } finally {
    restoreClock();
  }
  resetLogger();
});

test("hourly summary cadence: default interval keeps the trailing-hour window", async () => {
  quietLogger();
  const restoreClock = freezeClock(Date.now());
  try {
    await withTempDir(async (memoryDir) => {
      const { start, end } = windowBounds(Date.now(), 4);
      const entries: TranscriptEntry[] = [
        {
          role: "user",
          content: "INSIDE-LATE cadence window entry",
          timestamp: new Date(end.getTime() - 5 * 60_000).toISOString(),
          sessionKey: SESSION,
          turnId: "t2",
        },
        {
          role: "user",
          content: "INSIDE-EARLY cadence window entry",
          timestamp: new Date(start.getTime() + 5 * 60_000).toISOString(),
          sessionKey: SESSION,
          turnId: "t1",
        },
        {
          role: "user",
          content: "OUTSIDE-EARLY cadence window entry",
          timestamp: new Date(start.getTime() - 5 * 60_000).toISOString(),
          sessionKey: SESSION,
          turnId: "t3",
        },
      ];
      await stageTranscript(memoryDir, SESSION, entries);

      const { summarizer, calls } = await withSummarizer(memoryDir, undefined);
      const stats = await summarizer.runHourly();

      assert.equal(stats.summariesWritten, 1);
      assert.equal(calls.length, 1);
      assert.ok(calls[0]?.conversation.includes("INSIDE-LATE"), "recent hour still covered");
      assert.ok(!calls[0]?.conversation.includes("INSIDE-EARLY"), "older turns stay outside the 1h window");
      assert.ok(!calls[0]?.conversation.includes("OUTSIDE-EARLY"));
    });
  } finally {
    restoreClock();
  }
  resetLogger();
});
