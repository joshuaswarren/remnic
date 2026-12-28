import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { parseConfig } from "./config.js";
import { RecentTranscriptRing } from "./transcript-recent-ring.js";
import { TranscriptManager } from "./transcript.js";
import type { PluginConfig, TranscriptEntry } from "./types.js";

function makeConfig(memoryDir: string): PluginConfig {
  return parseConfig({ memoryDir, transcriptSkipChannelTypes: [] });
}

function entry(sessionKey: string, turnId: string, at: number, content = `content-${turnId}`): TranscriptEntry {
  return { sessionKey, turnId, role: "user", content, timestamp: new Date(at).toISOString() };
}

async function writeSession(memoryDir: string, sessionKey: string, entries: TranscriptEntry[]): Promise<void> {
  const paths = new TranscriptManager(makeConfig(memoryDir)).getTranscriptPath(sessionKey);
  const dir = path.join(memoryDir, "transcripts", paths.dir);
  await mkdir(dir, { recursive: true });
  await appendFile(path.join(dir, paths.file), `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
}

test("hydrated ring serves recent and session recalls without a transcript directory walk", async (t) => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-transcript-ring-hydrate-"));
  try {
    const now = Date.now();
    const a = [entry("agent:a:main", "a-old", now - 2 * 3_600_000), entry("agent:a:main", "a-new", now - 60_000)];
    const b = [entry("agent:b:main", "b-new", now - 30_000)];
    await writeSession(memoryDir, "agent:a:main", a);
    await writeSession(memoryDir, "agent:b:main", b);
    const manager = new TranscriptManager(makeConfig(memoryDir));
    await manager.initialize();

    let readdirCalls = 0;
    const realReaddir = fsp.readdir;
    t.mock.method(fsp, "readdir", async (...args: Parameters<typeof fsp.readdir>) => {
      readdirCalls++;
      return realReaddir(...args);
    });
    syncBuiltinESMExports();
    try {
      const global = await manager.readRecent(12);
      const scoped = await manager.readRecent(12, "agent:a:main");
      assert.deepEqual(
        global.map((e) => e.turnId),
        ["a-old", "a-new", "b-new"]
      );
      assert.deepEqual(
        scoped.map((e) => e.turnId),
        ["a-old", "a-new"]
      );
      assert.equal(readdirCalls, 0, "ring recall must not walk transcripts/");
      const diskManager = new TranscriptManager(makeConfig(memoryDir));
      assert.deepEqual(global, await diskManager.readRecent(12));
      assert.deepEqual(scoped, await diskManager.readRecent(12, "agent:a:main"));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("ring append updates global and per-session views and matches disk readRecent", async (t) => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-transcript-ring-append-"));
  try {
    const manager = new TranscriptManager(makeConfig(memoryDir));
    await manager.initialize();
    const now = Date.now();
    await manager.append(entry("agent:a:main", "a1", now - 120_000));
    await manager.append(entry("agent:b:main", "b1", now - 90_000));
    await manager.append(entry("agent:a:main", "a2", now - 30_000));

    let readdirCalls = 0;
    const realReaddir = fsp.readdir;
    t.mock.method(fsp, "readdir", async (...args: Parameters<typeof fsp.readdir>) => {
      readdirCalls++;
      return realReaddir(...args);
    });
    syncBuiltinESMExports();
    try {
      const global = await manager.readRecent(1);
      const limited = await manager.readRecent(1, undefined, 2);
      const scoped = await manager.readRecent(1, "agent:a:main");
      assert.deepEqual(
        global.map((e) => e.turnId),
        ["a1", "b1", "a2"]
      );
      assert.deepEqual(
        limited.map((e) => e.turnId),
        ["b1", "a2"]
      );
      assert.deepEqual(
        scoped.map((e) => e.turnId),
        ["a1", "a2"]
      );
      assert.equal(readdirCalls, 0);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    const diskManager = new TranscriptManager(makeConfig(memoryDir));
    assert.deepEqual(
      (await diskManager.readRecent(1)).map((e) => e.turnId),
      ["a1", "b1", "a2"]
    );
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("recent ring recall stays under 2 ms p50 with a populated in-memory ring", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-transcript-ring-latency-"));
  try {
    const now = Date.now();
    const entries: TranscriptEntry[] = [];
    for (let i = 0; i < 2000; i++) {
      entries.push(entry(`agent:${i % 20}:main`, `t${i}`, now - 6 * 3_600_000 + i * 1000, "x".repeat(200)));
    }
    await writeSession(memoryDir, "agent:0:main", entries);
    const manager = new TranscriptManager(makeConfig(memoryDir));
    await manager.initialize();
    const samples: number[] = [];
    for (let i = 0; i < 30; i++) {
      const start = performance.now();
      const got = await manager.readRecent(12, undefined, 50);
      samples.push(performance.now() - start);
      assert.equal(got.length, 50);
    }
    samples.sort((a, b) => a - b);
    assert.ok(samples[Math.floor(samples.length / 2)] < 2, `p50 ${samples[Math.floor(samples.length / 2)]} ms`);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("ring reports fallback when an evicted record could fall inside the requested window", () => {
  const ring = new RecentTranscriptRing({ maxGlobalEntries: 2, maxSessionEntries: 1 });
  const start = 1_000;
  ring.hydrate(
    [entry("agent:a:main", "one", 1_100), entry("agent:a:main", "two", 1_200), entry("agent:a:main", "three", 1_300)],
    start
  );
  assert.equal(ring.read(start, 2_000, undefined), null);
  assert.equal(
    ring
      .read(1_250, 2_000, undefined)
      ?.map((e) => e.turnId)
      .join(","),
    "three"
  );
  assert.equal(ring.read(start, 2_000, "agent:a:main"), null);
  assert.equal(
    ring
      .read(1_250, 2_000, "agent:a:main")
      ?.map((e) => e.turnId)
      .join(","),
    "three"
  );
});

test("forgetSession drops the session's rows from both rings and re-covers it on the next append", () => {
  const ring = new RecentTranscriptRing();
  const start = 1_000;
  const now = 2_000;
  ring.hydrate(
    [
      entry("agent:a:main", "a-one", now - 500),
      entry("agent:b:main", "b-one", now - 400),
      entry("agent:a:main", "a-two", now - 300),
    ],
    start
  );

  ring.forgetSession("agent:a:main");

  // Global reads lose the session's rows — a reset session must not leak into
  // unkeyed "Recent Conversation" recalls — while other sessions stay served.
  assert.deepEqual(
    ring.read(start, now, undefined)?.map((e) => e.turnId),
    ["b-one"]
  );
  // Scoped reads for the forgotten session refuse the ring and fall back to
  // disk (null), even though hydration coverage still holds globally.
  assert.equal(ring.read(start, now, "agent:a:main"), null);
  assert.deepEqual(ring.read(start, now, "agent:b:main")?.map((e) => e.turnId), ["b-one"]);

  // The next append re-covers the session starting at the new record: windows
  // reaching before it still fall back, windows inside it are served.
  ring.record(entry("agent:a:main", "a-three", now - 200));
  assert.equal(ring.read(start, now, "agent:a:main"), null);
  assert.deepEqual(
    ring.read(now - 200, now, "agent:a:main")?.map((e) => e.turnId),
    ["a-three"]
  );
  assert.deepEqual(
    ring.read(start, now, undefined)?.map((e) => e.turnId),
    ["b-one", "a-three"]
  );
});

test("forgetSession on an unknown session is a no-op", () => {
  const ring = new RecentTranscriptRing();
  const start = 1_000;
  ring.hydrate([entry("agent:a:main", "a-one", 1_500)], start);
  ring.forgetSession("agent:never-seen:main");
  ring.forgetSession("");
  assert.deepEqual(ring.read(start, 2_000, undefined)?.map((e) => e.turnId), ["a-one"]);
  assert.deepEqual(ring.read(start, 2_000, "agent:a:main")?.map((e) => e.turnId), ["a-one"]);
});
