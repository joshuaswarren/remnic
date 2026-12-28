/**
 * Recall phase-2 stall regression (issue #14050 shape): a questions/ dir
 * holding tens of thousands of files made readQuestions() serially open
 * every file on each cache miss, stalling recall phase 2 for many seconds.
 * The fix serves the cached set while one single-flight refresh repopulates
 * it, bounds the cold path behind opts.deadlineMs, and reads files in
 * parallel batches. These tests pin: warm serve < 50ms, stale serve < 50ms,
 * the deadline cut, and that the abandoned scan still fills the cache.
 */

import assert from "node:assert/strict";
import { utimes, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import path from "node:path";
import test from "node:test";

import { makeStorage } from "./harness.js";

/** Matches the deployment shape that exposed the stall. */
const QUESTION_COUNT = 33_188;
const SERVE_BUDGET_MS = 50;

function questionFileBody(id: string, priority: number): string {
  return (
    `---\nid: ${id}\ncreated: "2026-12-19T00:00:00.000Z"\npriority: ${priority}\n` +
    `resolved: false\n---\n\nQuestion ${id}?\n\n**Context:** ctx\n`
  );
}

async function seedQuestions(questionsDir: string, count: number): Promise<void> {
  for (let i = 0; i < count; i += 500) {
    await Promise.all(
      Array.from({ length: Math.min(500, count - i) }, (_, k) => {
        const n = i + k;
        return writeFile(
          path.join(questionsDir, `q-${String(n).padStart(5, "0")}.md`),
          questionFileBody(`q-${n}`, n % 10),
        );
      }),
    );
  }
}

test("readQuestions: warm and stale serves stay under 50ms on a 33k-file questions dir", async () => {
  const { storage, cleanup } = await makeStorage();
  try {
    const questionsDir = path.join(storage.dir, "questions");
    await seedQuestions(questionsDir, QUESTION_COUNT);

    // Cold scan populates the cache via batched parallel reads.
    const first = await storage.readQuestions();
    assert.equal(first.length, QUESTION_COUNT, "parallel scan must return every file");

    // Warm serve: dir stat + map lookup only.
    let t0 = performance.now();
    const warm = await storage.readQuestions();
    const warmMs = performance.now() - t0;
    assert.equal(warm.length, QUESTION_COUNT);
    assert.ok(warmMs < SERVE_BUDGET_MS, `warm serve took ${warmMs.toFixed(1)}ms, want < ${SERVE_BUDGET_MS}ms`);

    // A cross-process write bumps the dir mtime past loadedAt: the stale set
    // must serve immediately while the refresh repopulates in the background.
    await writeFile(path.join(questionsDir, "q-new.md"), questionFileBody("q-new", 9));
    await utimes(questionsDir, new Date(), new Date(Date.now() + 60_000));
    t0 = performance.now();
    const stale = await storage.readQuestions();
    const staleMs = performance.now() - t0;
    assert.equal(stale.length, QUESTION_COUNT, "stale serve returns the cached set");
    assert.ok(staleMs < SERVE_BUDGET_MS, `stale serve took ${staleMs.toFixed(1)}ms, want < ${SERVE_BUDGET_MS}ms`);

    // The background refresh lands the new question (poll until visible).
    const giveUp = Date.now() + 30_000;
    for (;;) {
      const now = await storage.readQuestions();
      if (now.some((q) => q.id === "q-new")) break;
      assert.ok(Date.now() < giveUp, "background refresh never landed q-new");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    await cleanup();
  }
});

test("readQuestions: deadlineMs bounds the cold path; the scan still fills the cache", async () => {
  const { storage, cleanup } = await makeStorage();
  try {
    const questionsDir = path.join(storage.dir, "questions");
    await seedQuestions(questionsDir, QUESTION_COUNT);

    const t0 = performance.now();
    const timed = await storage.readQuestions({ deadlineMs: 0 });
    const ms = performance.now() - t0;
    assert.deepEqual(timed, [], "a cut cold read serves nothing this call");
    assert.ok(ms < SERVE_BUDGET_MS, `deadline-bounded cold read took ${ms.toFixed(1)}ms`);

    // The abandoned scan is single-flight and keeps filling the cache, so a
    // later read returns the full set.
    const full = await storage.readQuestions();
    assert.equal(full.length, QUESTION_COUNT, "the background scan must populate the cache");
  } finally {
    await cleanup();
  }
});

test("readQuestions: batched scan returns all files sorted by descending priority", async () => {
  const { storage, cleanup } = await makeStorage();
  try {
    const questionsDir = path.join(storage.dir, "questions");
    await writeFile(path.join(questionsDir, "q-low.md"), questionFileBody("q-low", 1));
    await writeFile(path.join(questionsDir, "q-high.md"), questionFileBody("q-high", 9));
    await writeFile(path.join(questionsDir, "q-mid.md"), questionFileBody("q-mid", 5));

    const questions = await storage.readQuestions();
    assert.deepEqual(questions.map((q) => q.id), ["q-high", "q-mid", "q-low"]);
    assert.equal(questions[0].question, "Question q-high?");
    assert.equal(questions[0].resolved, false);
  } finally {
    await cleanup();
  }
});
