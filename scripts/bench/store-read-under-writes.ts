/**
 * How much file reading repeated full-store reads cost while another process
 * keeps writing memories, and what updating a memory by id costs afterwards.
 * The cached memories must equal an uncached read after each part.
 *
 *   node --conditions=remnic-source --import tsx scripts/bench/store-read-under-writes.ts [files] [write every ms] [reads]
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bumpMemoryCorpusVersionForDir } from "../../packages/remnic-core/src/memory-corpus-version.js";
import { StorageManager } from "../../packages/remnic-core/src/storage.js";
import type { MemoryFile } from "../../packages/remnic-core/src/types.js";

const DAY = "2026-01-15";
const PER_DAY_DIR = 1_000;

function document(id: string): string {
  const stamp = `${DAY}T10:00:00.000Z`;
  const body = Array.from({ length: 40 }, (_, word) => `word${(word * 7 + id.length) % 97}`).join(" ");
  return `---\nid: ${id}\ncategory: fact\ncreated: ${stamp}\nupdated: ${stamp}\nsource: bench\nconfidence: 0.8\nconfidenceTier: implied\ntags: ["bench"]\n---\n\n${id} ${body}\n`;
}

function memoryPath(root: string, index: number): string {
  const day = String(1 + (Math.floor(index / PER_DAY_DIR) % 28)).padStart(2, "0");
  const month = String(1 + (Math.floor(index / (PER_DAY_DIR * 28)) % 12)).padStart(2, "0");
  return path.join(root, "facts", `2025-${month}-${day}`, `fact-${index}.md`);
}

async function fill(root: string, files: number): Promise<void> {
  for (let start = 0; start < files; start += 200) {
    await Promise.all(
      Array.from({ length: Math.min(200, files - start) }, async (_, offset) => {
        const target = memoryPath(root, start + offset);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, document(`fact-${start + offset}`));
      }),
    );
  }
}

async function readCalls(): Promise<number> {
  const io = await readFile("/proc/self/io", "utf8");
  return Number(/syscr: (\d+)/.exec(io)?.[1] ?? 0);
}

function fingerprint(memories: readonly MemoryFile[]): string {
  const lines = memories.map((memory) => `${memory.path}\n${JSON.stringify(memory.frontmatter)}\n${memory.content}`).sort();
  return createHash("sha256").update(lines.join("\n\n")).digest("hex").slice(0, 16);
}

/** The other process: adds one memory, then edits an old one, and reports each change to the shared version file. */
async function write(root: string, everyMs: number, files: number): Promise<never> {
  for (let round = 0; ; round += 1) {
    const added = path.join(root, "facts", DAY, `peer-${round}.md`);
    await mkdir(path.dirname(added), { recursive: true });
    await writeFile(added, document(`peer-${round}`));
    bumpMemoryCorpusVersionForDir(root);
    await new Promise((resolve) => setTimeout(resolve, everyMs / 2));
    const edited = memoryPath(root, (round * 131) % files);
    await writeFile(edited, `${await readFile(edited, "utf8")}edit ${round}\n`);
    bumpMemoryCorpusVersionForDir(root);
    await new Promise((resolve) => setTimeout(resolve, everyMs / 2));
  }
}

async function main(): Promise<void> {
  const [files = 20_000, everyMs = 1_000, reads = 6] = process.argv.slice(2).map(Number);
  const root = await mkdtemp(path.join(os.tmpdir(), "remnic-store-read-"));
  let writer: ChildProcess | undefined;
  try {
    const storage = new StorageManager(root);
    await storage.ensureDirectories();
    await fill(root, files);
    bumpMemoryCorpusVersionForDir(root);
    writer = spawn(
      process.execPath,
      ["--conditions=remnic-source", "--import", "tsx", fileURLToPath(import.meta.url), "--writer", root, String(everyMs), String(files)],
      { stdio: "inherit" },
    );
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    for (let read = 1; read <= reads; read += 1) {
      const calls = await readCalls();
      const started = performance.now();
      const memories = await storage.readAllMemories();
      console.log(
        `read ${read}: ${memories.length} memories, ${Math.round(performance.now() - started)} ms, ${(await readCalls()) - calls} read calls`,
      );
    }
    writer.kill();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const cached = fingerprint(await storage.readAllMemories());
    const uncached = fingerprint(await storage.readAllMemories({ retainRaw: false }));
    console.log(`after the writer stopped: cached ${cached}, uncached ${uncached}, ${cached === uncached ? "identical" : "DIFFERENT"}`);
    const patches = [{ confidence: 0.5 }, { confidence: 0.6 }, { status: "superseded" }, { status: "superseded" }, { status: "superseded" }] as const;
    for (const [index, patch] of patches.entries()) {
      const calls = await readCalls();
      const started = performance.now();
      await storage.updateMemoryFrontmatter(`fact-${(index + 1) * 7}`, patch);
      console.log(
        `own update of ${Object.keys(patch).join()}: ${Math.round(performance.now() - started)} ms, ${(await readCalls()) - calls} read calls`,
      );
    }
    const updated = fingerprint(await storage.readAllMemories());
    const updatedUncached = fingerprint(await storage.readAllMemories({ retainRaw: false }));
    console.log(`after own updates: cached ${updated}, uncached ${updatedUncached}, ${updated === updatedUncached ? "identical" : "DIFFERENT"}`);
    console.log(`RSS ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
  } finally {
    writer?.kill();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--writer") {
  await write(process.argv[3] ?? "", Number(process.argv[4]), Number(process.argv[5]));
} else {
  await main();
}
