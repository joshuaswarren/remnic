import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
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
