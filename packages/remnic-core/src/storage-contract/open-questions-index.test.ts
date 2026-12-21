/**
 * In-memory open-questions index (post-#3871 hot-path regression).
 *
 * The hot path must never walk questions/: a warm index serves from memory
 * after one stat(), and writes through on create/update/resolve/archive.
 * External writes are caught by the directory-mtime fence; archived files
 * (questions/archive/) never reach the index.
 */

import assert from "node:assert/strict";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import path from "node:path";
import test from "node:test";

import { makeStorage } from "./harness.js";
import { StorageManager } from "../storage.js";

const QUESTION_COUNT = 33_188;
const SERVE_BUDGET_MS = 50;

function questionFileBody(id: string, priority: number, resolved = false): string {
  return (
    `---\nid: ${id}\ncreated: "2026-12-19T00:00:00.000Z"\npriority: ${priority}\n` +
    `resolved: ${resolved}\n---\n\nQuestion ${id}?\n\n**Context:** ctx\n`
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

test("readQuestions serves a warm index under 50ms without re-reading files", async () => {
  const { storage, cleanup } = await makeStorage();
  try {
    const questionsDir = path.join(storage.dir, "questions");
    await seedQuestions(questionsDir, QUESTION_COUNT);

    const first = await storage.readQuestions();
    assert.equal(first.length, QUESTION_COUNT, "cold scan returns every file");

    // Warm serve: one stat() + map lookup only, no directory walk.
    let t0 = performance.now();
    const warm = await storage.readQuestions({ unresolvedOnly: true });
    const warmMs = performance.now() - t0;
    assert.equal(warm.length, QUESTION_COUNT);
    assert.ok(warmMs < SERVE_BUDGET_MS, `warm index serve took ${warmMs.toFixed(1)}ms`);

    // An external write (dir mtime moves) must be picked up by the mtime
    // fence: the next read serves the stale index while a background scan
    // repopulates, and the following read sees the new file.
    await writeFile(
      path.join(questionsDir, "q-extra.md"),
      questionFileBody("q-extra", 9),
    );
    const stale = await storage.readQuestions({ unresolvedOnly: true });
    assert.equal(stale.length, QUESTION_COUNT, "mtime change serves stale index while refreshing");
    // The repopulating scan re-reads 33k files — allow the same 30s window
    // the sibling perf test grants its background refresh.
    const giveUp = Date.now() + 30_000;
    let afterExternal = await storage.readQuestions({ unresolvedOnly: true });
    while (!afterExternal.some((q) => q.id === "q-extra")) {
      assert.ok(Date.now() < giveUp, "external write never surfaced via mtime fence");
      await new Promise((resolve) => setTimeout(resolve, 50));
      afterExternal = await storage.readQuestions({ unresolvedOnly: true });
    }
  } finally {
    await cleanup();
  }
});

test("writeQuestion and resolveQuestion update the index without a re-scan", async () => {
  const { storage, cleanup } = await makeStorage();
  try {
    const questionsDir = path.join(storage.dir, "questions");
    await seedQuestions(questionsDir, 12);

    const initial = await storage.readQuestions({ unresolvedOnly: true });
    assert.equal(initial.length, 12);

    const id = await storage.writeQuestion("  New question?  ", "  ctx  ", 7);
    const afterWrite = await storage.readQuestions({ unresolvedOnly: true });
    assert.equal(afterWrite.length, 13, "write-through adds the new question");
    const written = afterWrite.find((q) => q.id === id);
    assert.ok(written);
    // The indexed record comes from parseQuestionFile — normalized exactly
    // like a full scan's output.
    assert.equal(written.question, "New question?");
    assert.equal(written.context, "ctx");

    // Zero-rescan proof: write-through deleted the legacy questionsCache
    // entry and only a real scan republishes it — if the post-write read
    // had tripped the mtime fence, a 12-file scan lands in milliseconds and
    // the entry reappears. It must stay absent.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(
      StorageManager.questionsCache.get(questionsDir),
      undefined,
      "a local write-through must not trigger a rescan",
    );

    assert.equal(await storage.resolveQuestion(id), true);
    const afterResolve = await storage.readQuestions({ unresolvedOnly: true });
    assert.equal(afterResolve.length, 12, "resolve-through drops the resolved question");
    assert.ok(!afterResolve.some((q) => q.id === id));

    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(
      StorageManager.questionsCache.get(questionsDir),
      undefined,
      "a local resolve-through must not trigger a rescan",
    );

    // Contrast: an external file create trips the fence — a background scan
    // runs and republishes the legacy entry.
    await writeFile(path.join(questionsDir, "q-ext.md"), questionFileBody("q-ext", 1));
    await storage.readQuestions();
    const giveUpExt = Date.now() + 5_000;
    while (StorageManager.questionsCache.get(questionsDir) === undefined) {
      assert.ok(Date.now() < giveUpExt, "external write never triggered a rescan");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    await cleanup();
  }
});

test("archived files never reach the index", async () => {
  const { storage, cleanup } = await makeStorage();
  try {
    const questionsDir = path.join(storage.dir, "questions");
    await mkdir(path.join(questionsDir, "archive"), { recursive: true });
    await writeFile(path.join(questionsDir, "q-open.md"), questionFileBody("q-open", 5));
    await writeFile(
      path.join(questionsDir, "archive", "q-old.md"),
      questionFileBody("q-old", 9, true),
    );

    const all = await storage.readQuestions();
    assert.deepEqual(all.map((q) => q.id), ["q-open"], "archive is not scanned");
    const open = await storage.readQuestions({ unresolvedOnly: true });
    assert.equal(open.length, 1);
  } finally {
    await cleanup();
  }
});

test("aged index serves stale-while-revalidate instead of a blocking cold scan", async () => {
  const { storage, cleanup } = await makeStorage();
  try {
    const questionsDir = path.join(storage.dir, "questions");
    await seedQuestions(questionsDir, 12);

    // Warm the index with one cold scan.
    const first = await storage.readQuestions();
    assert.equal(first.length, 12);

    // Age the index beyond the TTL but inside the stale-serve bound:
    // backdating the directory mtime puts the hot-path stat ahead of
    // the index fence. The next read must serve the stale index while
    // a fresh scan repopulates, not block on a cold scan.
    const aged = new Date(Date.now() - 2 * 60_000);
    await utimes(questionsDir, aged, aged);
    await writeFile(path.join(questionsDir, "q-late.md"), questionFileBody("q-late", 8));
    const t0 = performance.now();
    const stale = await storage.readQuestions();
    const ms = performance.now() - t0;
    assert.equal(stale.length, 12, "stale-serve returns the aged index, not a blocking scan");
    assert.ok(ms < SERVE_BUDGET_MS, `stale-serve took ${ms.toFixed(1)}ms`);

    let after = await storage.readQuestions();
    for (let i = 0; i < 200 && !after.some((q) => q.id === "q-late"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      after = await storage.readQuestions();
    }
    assert.ok(after.some((q) => q.id === "q-late"), "external write surfaces after refresh");
  } finally {
    await cleanup();
  }
});

test("write-through then aged index still serves stale (no 4s cold scan)", async () => {
  const { storage, cleanup } = await makeStorage();
  try {
    const questionsDir = path.join(storage.dir, "questions");
    await seedQuestions(questionsDir, 8);

    await storage.readQuestions(); // warm the index
    await storage.writeQuestion("Post-TTL write", "ctx", 6);

    // Age the index beyond the TTL but inside the stale-serve bound:
    // the read must serve the (write-through-updated) index and refresh
    // in the background, not block on a full cold scan.
    const now = new Date(Date.now() - 2 * 60_000);
    await utimes(questionsDir, now, now);
    const t0 = performance.now();
    const served = await storage.readQuestions();
    const ms = performance.now() - t0;
    assert.ok(served.length >= 9, "aged index still serves its records");
    assert.ok(ms < SERVE_BUDGET_MS, `stale-serve after write-through took ${ms.toFixed(1)}ms`);
    assert.ok(served.some((q) => q.question === "Post-TTL write"), "write-through record is present");
    // The write-through record must survive the background refresh
    // (generation-checked publish must not resurrect a pre-write snapshot).
    let settled = await storage.readQuestions();
    for (let i = 0; i < 200 && !settled.some((q) => q.question === "Post-TTL write"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      settled = await storage.readQuestions();
    }
    assert.ok(settled.some((q) => q.question === "Post-TTL write"), "write-through record survives refresh");
  } finally {
    await cleanup();
  }
});
