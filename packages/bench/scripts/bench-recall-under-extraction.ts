/**
 * Recall latency while memory extraction runs.
 *
 * Extraction does not only create memories. It also replaces old ones and writes
 * access counts back, several writes at a time. This runs that mix against the
 * full recall pipeline (`orchestrator.recall`, the path the agent hooks use) and
 * reports how long recall waits and how often it re-reads the whole store.
 *
 * Seeds a mkdtemp scratch store. No network, no LLM, no embeddings; the QMD
 * backend is a stub that answers at once, so the numbers are Remnic's own time.
 *
 * Run via tsx from the repo root:
 *   pnpm --filter @remnic/bench exec tsx scripts/bench-recall-under-extraction.ts
 * Overrides: BENCH_FACTS, BENCH_PREFERENCES, BENCH_RULES, BENCH_RECALL_RUNS,
 * BENCH_WRITERS (0 measures an idle store), BENCH_WRITE_PAUSE_MS.
 *
 * Prints one JSON object. The scratch store is removed on exit.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

import { Orchestrator, StorageManager, parseConfig } from "@remnic/core";

const FACTS = readCount("BENCH_FACTS", 20_000);
const PREFERENCES = readCount("BENCH_PREFERENCES", 200);
const RULES = readCount("BENCH_RULES", 600);
const RUNS = readCount("BENCH_RECALL_RUNS", 30);
const WRITERS = readCount("BENCH_WRITERS", 3);
const WRITE_PAUSE_MS = readCount("BENCH_WRITE_PAUSE_MS", 250);
const FILES_PER_FOLDER = 500;

function readCount(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number, 0 or more`);
  return value;
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0);
}

/** Copies of one stored memory, so every file has the format the store writes. */
async function seedCopies(folder: string, template: string, id: string, text: string, count: number): Promise<void> {
  for (let start = 0; start < count; start += FILES_PER_FOLDER) {
    const day = new Date(Date.UTC(2020, 0, 1 + start / FILES_PER_FOLDER)).toISOString().slice(0, 10);
    const dayFolder = path.join(folder, day);
    await mkdir(dayFolder, { recursive: true });
    const size = Math.min(FILES_PER_FOLDER, count - start);
    await Promise.all(
      Array.from({ length: size }, (_, offset) => {
        const copyId = `${id}-${start + offset}`;
        const body = template.replaceAll(id, copyId).replace(text, `${text} Copy ${start + offset}.`);
        return writeFile(path.join(dayFolder, `${copyId}.md`), body);
      }),
    );
  }
}

const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-extraction-bench-"));
const orchestrator = new Orchestrator(parseConfig({
  memoryDir,
  workspaceDir: path.join(memoryDir, "workspace"),
  qmdEnabled: true,
  qmdSearchStrategy: "lex",
  embeddingFallbackEnabled: false,
  namespacesEnabled: false,
}));
try {
  const { storage } = orchestrator;
  await storage.ensureDirectories();
  const seeds = [
    { category: "fact", folder: "facts", text: "Citrine launch port is 8312.", count: FACTS, source: "conversation" },
    { category: "preference", folder: "preferences", text: "I prefer short status reports.", count: PREFERENCES, source: "conversation" },
    { category: "rule", folder: "rules", text: "Name the commit in every report.", count: RULES, source: "instant-correction-rule" },
  ] as const;
  for (const seed of seeds) {
    const { id } = await storage.writeMemory(seed.category, seed.text, { source: seed.source });
    const written = await storage.getMemoryById(id);
    if (!written) throw new Error(`bench: seeded ${seed.category} missing after write`);
    await seedCopies(path.join(memoryDir, seed.folder), await readFile(written.path, "utf8"), id, seed.text, seed.count);
  }

  await orchestrator.initialize();
  await orchestrator.deferredReady;
  orchestrator.qmd.isAvailable = () => true;
  orchestrator.qmd.search = async () => [];

  // Who asked for the whole store: a recall, or the writers. Recall reads through
  // a second StorageManager, so this counts on the class. A background rebuild that
  // a recall starts counts for recall, although no recall waits for it.
  const reader = new AsyncLocalStorage<"recall" | "writer">();
  const corpusReads = { recall: 0, writer: 0 };
  const { readAllMemories } = StorageManager.prototype;
  StorageManager.prototype.readAllMemories = function (this: StorageManager, options) {
    const caller = reader.getStore();
    if (caller) corpusReads[caller] += 1;
    return readAllMemories.call(this, options);
  };

  // The first recall fills every cache and is reported apart.
  const firstStart = performance.now();
  await orchestrator.recall("which report style do I prefer", "extraction-bench");
  const firstRecallMs = Math.round(performance.now() - firstStart);

  let stopped = false;
  let writes = 0;
  const writer = async (name: number): Promise<void> => {
    let previous: string | undefined;
    for (let i = 0; !stopped; i++) {
      const { id } = await storage.writeMemory("fact", `Writer ${name} note ${i}: port ${name}${i}.`, { source: "conversation" });
      if (previous !== undefined) await storage.supersedeMemory(previous, id, "bench: value changed");
      previous = id;
      writes += 1;
      await sleep(WRITE_PAUSE_MS);
    }
  };
  const writers = Array.from({ length: WRITERS }, (_, name) => reader.run("writer", () => writer(name)));

  const loopDelay = monitorEventLoopDelay({ resolution: 5 });
  loopDelay.enable();
  const timings: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    await sleep(WRITE_PAUSE_MS);
    const start = performance.now();
    await reader.run("recall", () => orchestrator.recall(`which report style do I prefer, attempt ${i}`, "extraction-bench"));
    timings.push(performance.now() - start);
  }
  loopDelay.disable();
  stopped = true;
  await Promise.all(writers);

  process.stdout.write(`${JSON.stringify({
    benchmark: "recall-under-extraction",
    facts: FACTS,
    preferences: PREFERENCES,
    rules: RULES,
    writers: WRITERS,
    writes,
    runs: RUNS,
    firstRecallMs,
    p50Ms: percentile(timings, 50),
    p95Ms: percentile(timings, 95),
    maxMs: percentile(timings, 100),
    corpusReadsByRecall: corpusReads.recall,
    corpusReadsByWriters: corpusReads.writer,
    loopDelayP99Ms: Math.round(loopDelay.percentile(99) / 1e6),
    loopDelayMaxMs: Math.round(loopDelay.max / 1e6),
  }, null, 2)}\n`);
} finally {
  await orchestrator.destroy();
  await rm(memoryDir, { recursive: true, force: true });
}
