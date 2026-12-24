import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectContainedMarkdownPaths } from "./corpus-scan.js";
import { corpusScanWorker } from "./corpus-scan-worker-host.js";
import { orderWindowPaths } from "./storage/windowed-memory-read.js";
import { StorageManager } from "./storage.js";

async function withStore(run: (baseDir: string) => Promise<void>): Promise<void> {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), "remnic-scan-window-"));
  try {
    await run(baseDir);
  } finally {
    StorageManager.clearAllStaticCaches();
    await rm(baseDir, { recursive: true, force: true });
  }
}

test("a window walk holds the head of the full order for nested, mixed-case and accented names", async () => {
  await withStore(async (baseDir) => {
    const correctionsDir = path.join(baseDir, "corrections");
    const roots = ["facts", "Facts", "facts-old", "corrections", "preferences"];
    const startDirs = [...roots, "missing"].map((dir) => path.join(baseDir, dir));
    const days = ["2026-05-01", "2026-05-02", "2026-05-02-b", "café", "cafe", "Cafe", "a", "A", "a-b", "a.md-dir"];
    const names = ["x.md", "X.md", "é.md", "e.md", "z-1.md", "Z-1.md", "z.md"];
    for (const [d, dir] of roots.entries()) {
      for (const [i, day] of days.entries()) {
        if ((i + d) % 4 === 0) continue;
        const nested = path.join(baseDir, dir, day, i % 2 ? "deep" : "Deep");
        await mkdir(nested, { recursive: true });
        for (const [n, name] of names.entries()) {
          if ((n + i) % 3 !== 0) await writeFile(path.join(baseDir, dir, day, name), "", "utf-8");
          if ((n + i) % 2 === 0) await writeFile(path.join(nested, name), "", "utf-8");
        }
      }
    }
    const full = orderWindowPaths(await collectContainedMarkdownPaths({ baseDir, startDirs }), correctionsDir);
    assert.ok(full.length > 200);
    for (let limit = 1; limit <= full.length + 1; limit += 1) {
      const walked = await collectContainedMarkdownPaths({ baseDir, startDirs, window: { correctionsDir, limit } });
      assert.ok(walked.length <= limit * 2);
      assert.deepEqual(orderWindowPaths(walked, correctionsDir, limit).slice(0, limit), full.slice(0, limit), `limit ${limit}`);
    }
  });
});

test("a window walk holds the newest memories of all categories together", async () => {
  await withStore(async (baseDir) => {
    const correctionsDir = path.join(baseDir, "corrections");
    const roots = ["corrections", "decisions", "facts", "rules"];
    const startDirs = roots.map((dir) => path.join(baseDir, dir));
    let next = 0;
    const file = async (...parts: string[]) => {
      const target = path.join(baseDir, ...parts);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "", "utf-8");
    };
    for (let day = 1; day <= 6; day += 1) {
      for (let i = 0; i < 12; i += 1) {
        next += 1;
        // Any order of categories within a day, and some days without some categories.
        const dir = roots[(next * 7 + day) % roots.length] ?? "facts";
        const name = `${i % 3 ? "fact" : "rule"}-${1_798_000_000_000 + ((next * 37) % 101)}-${next}.md`;
        await file(dir, `2026-12-0${day}`, ...(i % 5 ? [] : ["deep"]), name);
      }
    }
    for (const dir of roots) for (const name of ["x.md", "rule-1798999999999-z.md"]) await file(dir, name);
    await file("facts", "imported", "2026-12-09", "fact-1798999999999-y.md");

    const full = orderWindowPaths(await collectContainedMarkdownPaths({ baseDir, startDirs }), correctionsDir);
    assert.equal(full.length, 72 + 8 + 1);
    for (let limit = 1; limit <= full.length + 1; limit += 1) {
      const walked = await collectContainedMarkdownPaths({ baseDir, startDirs, window: { correctionsDir, limit } });
      assert.deepEqual(orderWindowPaths(walked, correctionsDir, limit).slice(0, limit), full.slice(0, limit), `limit ${limit}`);
    }
  });
});

test("many older rules do not push the newest facts out of a bounded window", async () => {
  await withStore(async (baseDir) => {
    const memory = async (category: string, dir: string, day: string, createdMs: number) => {
      const id = `${category}-${createdMs}-a`;
      const created = new Date(createdMs).toISOString();
      await mkdir(path.join(baseDir, dir, day), { recursive: true });
      const body = `---\nid: ${id}\ncategory: ${category}\ncreated: ${created}\n---\n\n${id}\n`;
      await writeFile(path.join(baseDir, dir, day, `${id}.md`), body, "utf-8");
      return id;
    };
    for (let i = 0; i < 60; i += 1) await memory("rule", "rules", "2026-12-23", 1_798_000_000_000 + i);
    const newest = [await memory("fact", "facts", "2026-12-24", 1_798_080_000_000), await memory("fact", "facts", "2026-12-23", 1_798_000_000_100)];

    const { memories } = await new StorageManager(baseDir).readMemoriesWindow({ maxMemories: 48 });
    assert.equal(memories.length, 48);
    assert.deepEqual(memories.slice(0, 2).map(({ frontmatter }) => frontmatter.id), newest);
  });
});

test("a window walk opens the newest directories only, and a strict scan opens all of them", async () => {
  await withStore(async (baseDir) => {
    const startDirs = ["facts", "corrections"].map((dir) => path.join(baseDir, dir));
    for (const dir of startDirs) {
      for (let day = 10; day < 60; day += 1) {
        await mkdir(path.join(dir, `day-${day}`), { recursive: true });
        for (let i = 0; i < 10; i += 1) await writeFile(path.join(dir, `day-${day}`, `${i}.md`), "", "utf-8");
      }
    }
    // The walk checks for cancellation at every directory and entry it visits.
    const visits = async (options: { window?: { correctionsDir: string; limit: number }; propagateReadErrors?: boolean }) => {
      let count = 0;
      await collectContainedMarkdownPaths({ baseDir, startDirs, checkCancelled: () => { count += 1; }, ...options });
      return count;
    };
    const window = { correctionsDir: startDirs[1], limit: 20 };
    const everything = await visits({});
    assert.ok(everything > 1000);
    assert.ok((await visits({ window })) < 160);
    assert.equal(await visits({ window, propagateReadErrors: true }), everything);
  });
});

test("a bounded window read receives only its candidates and returns what the full order would", async (t) => {
  await withStore(async (baseDir) => {
    for (const [dir, count] of [["facts", 60], ["corrections", 9], ["preferences", 20]] as const) {
      const day = path.join(baseDir, dir, "2026-05-01");
      await mkdir(day, { recursive: true });
      for (let i = 0; i < count; i += 1) {
        // Every fourth file is malformed: it uses up inspection budget and yields no memory.
        const id = `${dir}-${String(i).padStart(3, "0")}`;
        const body = i % 4 === 3 ? "no frontmatter" : `---\nid: ${id}\ncategory: fact\ncreated: 2026-05-01T00:00:00.000Z\n---\n\n${id}\n`;
        await writeFile(path.join(day, `${id}.md`), body, "utf-8");
      }
    }
    const storage = new StorageManager(baseDir);
    const expected = orderWindowPaths(await storage.collectActiveMemoryPaths(), path.join(baseDir, "corrections"));

    const request = t.mock.method(corpusScanWorker, "request");
    for (const maxMemories of [1, 5, 12]) {
      const window = await storage.readMemoriesWindow({ maxMemories });
      assert.equal(window.memories.length, maxMemories);
      assert.deepEqual(window.filePaths, expected.slice(0, window.filePaths.length));
      const walked = await request.mock.calls.at(-1)?.result;
      assert.ok(Array.isArray(walked) && walked.length <= maxMemories * 4, "the main thread never receives the whole store");
    }
    assert.deepEqual((await storage.readMemoriesWindow()).filePaths, expected);
  });
});
