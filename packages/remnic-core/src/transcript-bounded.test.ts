import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { readBoundedRecentEntries } from "./transcript-recent.js";
import type { TranscriptEntry } from "./types.js";

function entry(sessionKey: string, turnId: string, at: number): TranscriptEntry {
  return { sessionKey, turnId, role: "user", content: `content-${turnId}`, timestamp: new Date(at).toISOString() };
}

async function writeDaily(
  root: string,
  channel: string,
  date: string,
  entries: TranscriptEntry[],
): Promise<string> {
  const dir = path.join(root, "main", channel);
  await mkdir(dir, { recursive: true });
  const rel = path.join("main", channel, `${date}.jsonl`);
  await writeFile(path.join(root, rel), `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return rel;
}

test("bounded read visits only daily partitions overlapping the window", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "remnic-bounded-"));
  try {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
    const old = new Date(now - 10 * 86_400_000).toISOString().slice(0, 10);
    const files = [
      await writeDaily(root, "a", today, [entry("a", "today", now - 60_000)]),
      await writeDaily(root, "b", yesterday, [entry("b", "yesterday", now - 86_400_000 + 60_000)]),
      await writeDaily(root, "c", old, [entry("c", "old", now - 10 * 86_400_000)]),
    ];
    const end = new Date(now + 1);
    const start = new Date(now - 12 * 3_600_000);
    const got = await readBoundedRecentEntries(root, files, start, end, 64);
    // Only the today partition overlaps [start - 1d, end + 1d) in a way
    // that can hold window entries; the old file must never be visited.
    assert.deepEqual(got.map((e) => e.turnId), ["today"]);
    // A 48h window covers yesterday too, and the old file still stays out.
    const wide = await readBoundedRecentEntries(root, files, new Date(now - 48 * 3_600_000), end, 64);
    assert.deepEqual(wide.map((e) => e.turnId), ["yesterday", "today"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bounded read stops at the file budget, newest-modified first", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "remnic-bounded-budget-"));
  try {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const files: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      files.push(await writeDaily(root, `ch${i}`, today, [entry(`s${i}`, `t${i}`, now - (i + 1) * 60_000)]));
    }
    const end = new Date(now + 1);
    const start = new Date(now - 12 * 3_600_000);
    // Budget of 2: only two files are visited, so at most two entries
    // can come back, and the result stays timestamp-sorted.
    const got = await readBoundedRecentEntries(root, files, start, end, 2);
    assert.ok(got.length <= 2, `budget must cap visited files, got ${got.length}`);
    const stamps = got.map((e) => new Date(e.timestamp).getTime());
    assert.deepEqual(stamps, [...stamps].sort((a, b) => a - b));
    // mtime ordering: give the files distinct mtimes and confirm the
    // budget visits the newest-mtime file first (budget of 1 returns
    // exactly that file's entry).
    for (let i = 0; i < files.length; i += 1) {
      await utimes(
        path.join(root, files[i]),
        new Date(now - (i + 1) * 60_000),
        new Date(now - (i + 1) * 60_000),
      );
    }
    const newest = await readBoundedRecentEntries(root, files, start, end, 1);
    assert.deepEqual(newest.map((e) => e.turnId), ["t0"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dated partitions win the budget over newer-modified legacy files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "remnic-bounded-legacy-"));
  try {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const dated = await writeDaily(root, "a", today, [entry("a", "dated", now - 60_000)]);
    const legacy = path.join("main", "a", "legacy.jsonl");
    await writeFile(
      path.join(root, legacy),
      `${JSON.stringify(entry("a", "legacy", now - 30_000))}\n`,
    );
    // The legacy file carries the NEWER mtime: without dated-first
    // ordering a budget of 1 would spend the whole visit on it.
    await utimes(path.join(root, dated), new Date(now - 3_600_000), new Date(now - 3_600_000));
    await utimes(path.join(root, legacy), new Date(now), new Date(now));
    const got = await readBoundedRecentEntries(
      root,
      [dated, legacy],
      new Date(now - 12 * 3_600_000),
      new Date(now + 1),
      1,
    );
    assert.deepEqual(
      got.map((e) => e.turnId),
      ["dated"],
      "the dated partition must claim the single visit, not the newer legacy file",
    );
    // Budget left over visits the legacy file too; the result is
    // timestamp-sorted, so the older dated entry leads.
    const wide = await readBoundedRecentEntries(
      root,
      [dated, legacy],
      new Date(now - 12 * 3_600_000),
      new Date(now + 1),
      2,
    );
    assert.deepEqual(wide.map((e) => e.turnId), ["dated", "legacy"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a saturated dated budget stats no undated files at all", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "remnic-bounded-nostat-"));
  try {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const files = [
      await writeDaily(root, "a", today, [entry("a", "t0", now - 60_000)]),
      await writeDaily(root, "b", today, [entry("b", "t1", now - 30_000)]),
      path.join("main", "a", "legacy.jsonl"),
    ];
    await writeFile(
      path.join(root, files[2]),
      `${JSON.stringify(entry("a", "legacy", now - 15_000))}\n`,
    );
    const end = new Date(now + 1);
    const start = new Date(now - 12 * 3_600_000);
    // Count stat calls per path; the legacy file must never be stat'd when
    // dated files saturate the budget (otherwise its entry could surface).
    let legacyStats = 0;
    // SAFETY: the wrapper's shape matches `stat(path, opts)` exactly, so the
    // seam parameter still receives the real fs signature; the cast only
    // restores the narrowed overload oxlint loses through the closure.
    const countingStat = ((p: string, opts?: { bigint?: boolean }) => {
      if (p.endsWith("legacy.jsonl")) legacyStats += 1;
      return stat(p, opts);
    }) as typeof stat;
    const got = await readBoundedRecentEntries(root, files, start, end, 2, countingStat);
    assert.deepEqual(got.map((e) => e.turnId), ["t0", "t1"]);
    assert.equal(legacyStats, 0, "saturated budget must not stat the legacy file at all");
    // And the reverse bound: the undated file IS visited when budget
    // remains — proof the gate only skips it when dated files saturate.
    const wide = await readBoundedRecentEntries(root, files, start, end, 5, countingStat);
    assert.deepEqual(wide.map((e) => e.turnId), ["t0", "t1", "legacy"]);
    assert.ok(legacyStats > 0, "remaining budget must stat the legacy file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the budget spends exactly maxFiles visits, newest-mtime first", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "remnic-bounded-exact-"));
  try {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const files: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      files.push(await writeDaily(root, `ch${i}`, today, [entry(`s${i}`, `t${i}`, now - (i + 1) * 60_000)]));
    }
    // Newest-mtime first: t0 is the most recently modified file.
    for (let i = 0; i < files.length; i += 1) {
      const at = new Date(now - i * 60_000);
      await utimes(path.join(root, files[i]), at, at);
    }
    const got = await readBoundedRecentEntries(
      root,
      files,
      new Date(now - 12 * 3_600_000),
      new Date(now + 1),
      2,
    );
    assert.deepEqual(
      got.map((e) => e.turnId),
      ["t1", "t0"],
      "exactly the two newest-modified files are visited, result timestamp-sorted",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bounded read rejects a non-positive budget", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "remnic-bounded-bad-"));
  try {
    const now = new Date();
    await assert.rejects(
      readBoundedRecentEntries(root, [], now, now, 0),
      RangeError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
