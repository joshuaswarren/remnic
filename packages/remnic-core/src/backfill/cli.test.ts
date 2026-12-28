import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { z } from "zod";

import type { ImportTurn } from "../bulk-import/types.js";
import { runBackfillCliCommand } from "./cli.js";
import { loadBackfillState } from "./state.js";

const importJsonSchema = z.looseObject({
  dryRun: z.boolean(),
  plan: z.looseObject({
    sessions: z.array(z.looseObject({ sessionId: z.string() })),
    totals: z.looseObject({ sessionsPlanned: z.number() }),
  }),
  replay: z.union([z.looseObject({ sessionsImported: z.number() }), z.null()]),
});

const checkJsonSchema = z.looseObject({
  baseline: z.looseObject({ hits: z.number(), total: z.number() }),
  current: z.looseObject({ hits: z.number(), total: z.number() }),
  delta: z.looseObject({ hits: z.number(), rate: z.number() }),
});

const statusJsonSchema = z.looseObject({
  firstImportAt: z.string(),
  importedSessions: z.looseObject({
    total: z.number(),
    bySource: z.record(z.string(), z.number()),
  }),
  turnFingerprints: z.number(),
  remaining: z.looseObject({ sessionsPlanned: z.number() }),
});

interface CapturedIo {
  stdout: string;
  stderr: string;
  io: { stdout: (text: string) => void; stderr: (text: string) => void };
}

function captureIo(): CapturedIo {
  const captured: CapturedIo = {
    stdout: "",
    stderr: "",
    io: {
      stdout: (text) => {
        captured.stdout += text;
      },
      stderr: (text) => {
        captured.stderr += text;
      },
    },
  };
  return captured;
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-backfill-cli-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const CLAUDE_JLINES = [
  JSON.stringify({
    type: "user",
    sessionId: "s-1",
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: "Which editor do I use?" },
  }),
  JSON.stringify({
    type: "assistant",
    sessionId: "s-1",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "You use Neovim." }] },
  }),
].join("\n");

async function writeClaudeDir(root: string): Promise<string> {
  const dir = path.join(root, "claude-logs");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "s-1.jsonl"), CLAUDE_JLINES, "utf8");
  return dir;
}

test("backfill --help prints usage and exits 0", async () => {
  await withDir(async (dir) => {
    const captured = captureIo();
    const code = await runBackfillCliCommand(
      { homeDir: dir, memoryDir: path.join(dir, "memory"), io: captured.io },
      ["--help"],
    );
    assert.equal(code, 0);
    assert.match(captured.stdout, /remnic backfill/);
    assert.match(captured.stdout, /--dry-run/);
  });
});

test("backfill --dry-run reports the plan and writes nothing", async () => {
  await withDir(async (dir) => {
    const logDir = await writeClaudeDir(dir);
    const memoryDir = path.join(dir, "memory");
    const captured = captureIo();
    let ingestCalls = 0;
    const code = await runBackfillCliCommand(
      {
        homeDir: dir,
        memoryDir,
        io: captured.io,
        ingest: async () => {
          ingestCalls += 1;
        },
      },
      ["--source", "claude", "--dir", logDir, "--dry-run"],
    );
    assert.equal(code, 0);
    assert.match(captured.stdout, /backfill dry run/);
    assert.match(captured.stdout, /1 session\(s\), 2 turn\(s\) to replay/);
    assert.match(captured.stdout, /claude s-1: 2 turn\(s\)/);
    assert.equal(ingestCalls, 0);
    const state = await loadBackfillState(memoryDir);
    assert.deepEqual(state.state.importedSessions, {});
  });
});

test("backfill replays sessions once and records state so a re-run skips them", async () => {
  await withDir(async (dir) => {
    const logDir = await writeClaudeDir(dir);
    const memoryDir = path.join(dir, "memory");
    const ingested: ImportTurn[][] = [];
    const deps = {
      homeDir: dir,
      memoryDir,
      io: captureIo().io,
      ingest: async (turns: ImportTurn[]) => {
        ingested.push(turns);
      },
      now: () => new Date("2026-12-20T00:00:00.000Z"),
    };

    const first = captureIo();
    const firstCode = await runBackfillCliCommand(
      { ...deps, io: first.io },
      ["--source", "claude", "--dir", logDir],
    );
    assert.equal(firstCode, 0);
    assert.match(first.stdout, /backfill: imported 1 session\(s\), 2 turn\(s\)/);
    assert.equal(ingested.length, 1);
    assert.deepEqual(
      ingested[0].map((turn) => turn.content),
      ["Which editor do I use?", "You use Neovim."],
    );
    assert.equal(ingested[0][0].sourceConnector, "backfill-claude");

    const state = await loadBackfillState(memoryDir);
    assert.equal(
      state.state.importedSessions.claude["s-1"],
      "2026-12-20T00:00:00.000Z",
    );

    const second = captureIo();
    const secondCode = await runBackfillCliCommand(
      { ...deps, io: second.io },
      ["--source", "claude", "--dir", logDir],
    );
    assert.equal(secondCode, 0);
    assert.equal(ingested.length, 1);
    assert.match(second.stdout, /0 session\(s\), 0 turn\(s\) to replay/);
    assert.match(second.stdout, /skipped claude s-1: already-imported/);
  });
});

test("backfill honors --limit 1 and --json output", async () => {
  await withDir(async (dir) => {
    const logDir = path.join(dir, "claude-logs");
    await mkdir(logDir, { recursive: true });
    await writeFile(path.join(logDir, "s-1.jsonl"), CLAUDE_JLINES, "utf8");
    await writeFile(
      path.join(logDir, "s-2.jsonl"),
      JSON.stringify({
        type: "user",
        sessionId: "s-2",
        message: { role: "user", content: "What is my favorite language?" },
      }),
      "utf8",
    );
    const memoryDir = path.join(dir, "memory");
    const captured = captureIo();
    const code = await runBackfillCliCommand(
      {
        homeDir: dir,
        memoryDir,
        io: captured.io,
        ingest: async () => {},
      },
      ["--source", "claude", "--dir", logDir, "--limit", "1", "--json"],
    );
    assert.equal(code, 0);
    const parsed = importJsonSchema.parse(JSON.parse(captured.stdout));
    assert.equal(parsed.dryRun, false);
    assert.equal(parsed.plan.sessions.length, 1);
    assert.equal(parsed.plan.totals.sessionsPlanned, 1);
    assert.equal(parsed.replay?.sessionsImported, 1);
  });
});

test("backfill check records a baseline and reports the recall delta afterwards", async () => {
  await withDir(async (dir) => {
    const memoryDir = path.join(dir, "memory");
    const questionsPath = path.join(dir, "questions.json");
    await writeFile(
      questionsPath,
      JSON.stringify([
        { question: "Which editor do I use?", answer: "Neovim" },
        { question: "Какие ответы я предпочитаю?", answer: "короткие" },
      ]),
      "utf8",
    );
    let corpus: string[] = [];
    const deps = {
      homeDir: dir,
      memoryDir,
      recall: async () => corpus,
      now: () => new Date("2026-12-20T00:00:00.000Z"),
    };

    const baselineIo = captureIo();
    const baselineCode = await runBackfillCliCommand(
      { ...deps, io: baselineIo.io },
      ["check", "--questions", questionsPath, "--baseline"],
    );
    assert.equal(baselineCode, 0);
    assert.match(baselineIo.stdout, /recorded baseline 0\/2 \(0%\)/);
    const state = await loadBackfillState(memoryDir);
    assert.equal(Object.keys(state.state.recallBaselines).length, 1);

    corpus = ["I use Neovim for coding.", "Я предпочитаю короткие ответы."];
    const afterIo = captureIo();
    const afterCode = await runBackfillCliCommand(
      { ...deps, io: afterIo.io },
      ["check", "--questions", questionsPath],
    );
    assert.equal(afterCode, 0);
    assert.match(afterIo.stdout, /recall 0\/2 → 2\/2 \(\+2 hits, \+100 pts\)/);
    assert.match(afterIo.stdout, /ru: 0\/1 → 1\/1/);

    const jsonIo = captureIo();
    await runBackfillCliCommand(
      { ...deps, io: jsonIo.io },
      ["check", "--questions", questionsPath, "--json"],
    );
    const report = checkJsonSchema.parse(JSON.parse(jsonIo.stdout));
    assert.equal(report.baseline.hits, 0);
    assert.equal(report.current.hits, 2);
    assert.deepEqual(report.delta, { hits: 2, rate: 1 });
  });
});

test("backfill check without a baseline reports the score plus the hint", async () => {
  await withDir(async (dir) => {
    const questionsPath = path.join(dir, "questions.json");
    await writeFile(
      questionsPath,
      JSON.stringify([{ question: "Which editor do I use?", answer: "Neovim" }]),
      "utf8",
    );
    const captured = captureIo();
    const code = await runBackfillCliCommand(
      {
        homeDir: dir,
        memoryDir: path.join(dir, "memory"),
        io: captured.io,
        recall: async () => ["I use Neovim for coding."],
      },
      ["check", "--questions", questionsPath],
    );
    assert.equal(code, 0);
    assert.match(captured.stdout, /recall 1\/1 \(100%\)/);
    assert.match(captured.stdout, /no baseline recorded/);
  });
});

test("backfill reports usage errors with exit code 1", async () => {
  await withDir(async (dir) => {
    const deps = { homeDir: dir, memoryDir: path.join(dir, "memory") };

    const unknown = captureIo();
    assert.equal(
      await runBackfillCliCommand({ ...deps, io: unknown.io }, ["nope"]),
      1,
    );
    assert.match(unknown.stderr, /unknown subcommand 'nope'/);

    const badSource = captureIo();
    assert.equal(
      await runBackfillCliCommand(
        { ...deps, io: badSource.io, ingest: async () => {} },
        ["--source", "slack"],
      ),
      1,
    );
    assert.match(badSource.stderr, /unknown source 'slack'/);

    const noQuestions = captureIo();
    assert.equal(
      await runBackfillCliCommand({ ...deps, io: noQuestions.io, recall: async () => [] }, [
        "check",
      ]),
      1,
    );
    assert.match(noQuestions.stderr, /needs --questions/);
  });
});

test("backfill import refuses while another import holds the run lock", async () => {
  await withDir(async (dir) => {
    const logDir = await writeClaudeDir(dir);
    const memoryDir = path.join(dir, "memory");
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const firstIo = captureIo();
    const firstCode = runBackfillCliCommand(
      {
        homeDir: dir,
        memoryDir,
        io: firstIo.io,
        ingest: async () => {
          started.resolve();
          await gate.promise;
        },
      },
      ["--source", "claude", "--dir", logDir],
    );
    try {
      // The first import has entered ingest → the run lock is held.
      await started.promise;

      const secondIo = captureIo();
      const secondCode = await runBackfillCliCommand(
        {
          homeDir: dir,
          memoryDir,
          io: secondIo.io,
          ingest: async () => {},
        },
        ["--source", "claude", "--dir", logDir],
      );
      assert.equal(secondCode, 1);
      assert.match(secondIo.stderr, /another backfill is already running/);
    } finally {
      // Never leave the first command pending on an assertion failure.
      gate.resolve();
    }
    assert.equal(await firstCode, 0);
    assert.match(firstIo.stdout, /imported 1 session\(s\)/);
  });
});

test("backfill skips sessions started after the first import (seen-live)", async () => {
  await withDir(async (dir) => {
    const logDir = await writeClaudeDir(dir);
    const memoryDir = path.join(dir, "memory");
    const deps = {
      homeDir: dir,
      memoryDir,
      io: captureIo().io,
      ingest: async () => {},
      now: () => new Date("2026-06-01T00:00:00.000Z"),
    };
    const first = captureIo();
    assert.equal(
      await runBackfillCliCommand({ ...deps, io: first.io }, ["--source", "claude", "--dir", logDir]),
      0,
    );

    // A session logged while the "live lane" was already active.
    await writeFile(
      path.join(logDir, "s-live.jsonl"),
      JSON.stringify({
        type: "user",
        sessionId: "s-live",
        timestamp: "2026-07-01T00:00:00.000Z",
        message: { role: "user", content: "a live-era session" },
      }),
      "utf8",
    );
    const second = captureIo();
    assert.equal(
      await runBackfillCliCommand({ ...deps, io: second.io }, ["--source", "claude", "--dir", logDir]),
      0,
    );
    assert.match(second.stdout, /skipped claude s-live: seen-live/);
    assert.match(second.stdout, /0 session\(s\), 0 turn\(s\) to replay/);
  });
});

test("backfill --since/--until bound the replay window", async () => {
  await withDir(async (dir) => {
    const logDir = path.join(dir, "claude-logs");
    await mkdir(logDir, { recursive: true });
    for (const [id, ts] of [
      ["s-jan", "2026-01-01T00:00:00.000Z"],
      ["s-feb", "2026-02-01T00:00:00.000Z"],
    ] as const) {
      await writeFile(
        path.join(logDir, `${id}.jsonl`),
        JSON.stringify({
          type: "user",
          sessionId: id,
          timestamp: ts,
          message: { role: "user", content: `message from ${id}` },
        }),
        "utf8",
      );
    }
    const memoryDir = path.join(dir, "memory");
    const captured = captureIo();
    const code = await runBackfillCliCommand(
      {
        homeDir: dir,
        memoryDir,
        io: captured.io,
        ingest: async () => {},
      },
      ["--source", "claude", "--dir", logDir, "--since", "2026-01-15", "--dry-run"],
    );
    assert.equal(code, 0);
    assert.match(captured.stdout, /claude s-feb/);
    assert.match(captured.stdout, /skipped claude s-jan: date-window/);

    const untilIo = captureIo();
    const untilCode = await runBackfillCliCommand(
      {
        homeDir: dir,
        memoryDir,
        io: untilIo.io,
        ingest: async () => {},
      },
      ["--source", "claude", "--dir", logDir, "--until", "2026-01-15", "--dry-run"],
    );
    assert.equal(untilCode, 0);
    assert.match(untilIo.stdout, /claude s-jan/);
    assert.match(untilIo.stdout, /skipped claude s-feb: date-window/);
  });
});

test("backfill status reports imported sessions, the live watermark, and remaining work", async () => {
  await withDir(async (dir) => {
    const logDir = await writeClaudeDir(dir);
    const memoryDir = path.join(dir, "memory");

    const beforeIo = captureIo();
    assert.equal(
      await runBackfillCliCommand(
        { homeDir: dir, memoryDir, io: beforeIo.io },
        ["status", "--dir", logDir],
      ),
      0,
    );
    assert.match(beforeIo.stdout, /no import yet/);
    assert.match(beforeIo.stdout, /remaining: 1 session\(s\), 2 turn\(s\)/);

    const importIo = captureIo();
    assert.equal(
      await runBackfillCliCommand(
        {
          homeDir: dir,
          memoryDir,
          io: importIo.io,
          ingest: async () => {},
          now: () => new Date("2026-06-01T00:00:00.000Z"),
        },
        ["--source", "claude", "--dir", logDir],
      ),
      0,
    );

    const afterIo = captureIo();
    assert.equal(
      await runBackfillCliCommand(
        { homeDir: dir, memoryDir, io: afterIo.io },
        ["status", "--dir", logDir, "--json"],
      ),
      0,
    );
    const status = statusJsonSchema.parse(JSON.parse(afterIo.stdout));
    assert.equal(status.firstImportAt, "2026-06-01T00:00:00.000Z");
    assert.equal(status.importedSessions.total, 1);
    assert.equal(status.importedSessions.bySource.claude, 1);
    assert.equal(status.turnFingerprints, 2);
    assert.equal(status.remaining.sessionsPlanned, 0);
  });
});
