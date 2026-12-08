/**
 * Synthetic-corpus measurement for the hot-memories cache (readAllMemories).
 *
 * Generates N memory files (realistic frontmatter, 1-4 KB bodies) in a temp
 * namespace, then reports:
 *   - heap held by the cache after one readAllMemories() (GC-forced delta)
 *   - peak heap above the pre-scan baseline during a re-scan triggered by one
 *     out-of-band file edit (does the re-scan build a second full copy while
 *     the old entry is still cached?)
 *   - re-scan wall time and the hotCacheReadStats counters
 *
 * Run: NODE_OPTIONS=--expose-gc tsx scripts/bench-memory-cache.ts   (BENCH_FILES env to size)
 */
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { clearMemoryCache, hotCacheReadStats } from "../src/memory-cache.js";
import { bumpMemoryCorpusVersionForDir } from "../src/memory-corpus-version.js";
import { StorageManager } from "../src/storage.js";
import { RECALL_FALLBACK_DIRS } from "../src/utils/category-dir.js";

const FILES = Number(process.env.BENCH_FILES ?? 20000);
const CATEGORIES = RECALL_FALLBACK_DIRS.slice(0, 4);
const TYPES = ["fact", "insight", "decision", "observation", "note", "reference"];
const SOURCES = ["claude", "cursor", "manual", "api", "sync", "openclaw"];
const TAGS = ["infra", "billing", "search", "onboarding", "perf", "docs"];

function body(i: number): string {
  const target = 1024 + (i % 3072);
  const paragraphs: string[] = [];
  let size = 0;
  for (let p = 0; size < target; p++) {
    const para = `Paragraph ${p} of record ${i}. The retrieval pipeline ranks candidates by recency, entity overlap, and confidence tier before the verifier re-scores the shortlist. Record ${i} paragraph ${p} covers corpus hygiene, tier demotion policy, and the consolidation provenance chain that guards supersession edges.\n\n`;
    paragraphs.push(para);
    size += para.length;
  }
  return paragraphs.join("");
}

function frontmatter(i: number, dir: string): string {
  const stamp = new Date(Date.UTC(2026, 10, 1 + (i % 30), i % 24, i % 60)).toISOString();
  return [
    "---",
    `id: bench-${i}`,
    `category: ${dir}`,
    `type: ${TYPES[i % TYPES.length]}`,
    `source: ${SOURCES[i % SOURCES.length]}`,
    "status: active",
    `confidence: ${(0.5 + (i % 50) / 100).toFixed(2)}`,
    `confidenceTier: ${i % 3 === 0 ? "high" : i % 3 === 1 ? "medium" : "low"}`,
    `created: ${stamp}`,
    `updated: ${stamp}`,
    `tags: [${TAGS[i % TAGS.length]}, ${TAGS[(i + 3) % TAGS.length]}]`,
    `entityRef: entity-${i % 2000}`,
    "---",
    "",
  ].join("\n");
}

async function generate(memoryDir: string, count: number): Promise<string[]> {
  const paths: string[] = [];
  for (let i = 0; i < count; i++) {
    const dir = CATEGORIES[i % CATEGORIES.length];
    const dirPath = path.join(memoryDir, dir);
    if (i < CATEGORIES.length) await mkdir(dirPath, { recursive: true });
    const filePath = path.join(dirPath, `bench-${String(i).padStart(6, "0")}.md`);
    await writeFile(filePath, frontmatter(i, dir) + body(i));
    paths.push(filePath);
  }
  return paths;
}

// SAFETY: --expose-gc installs the gc global only when node runs with the flag; the cast names that documented runtime shape.
const gcFn: (() => void) | undefined = (globalThis as { gc?: () => void }).gc;
function gc(): void {
  gcFn?.();
}

function heapMB(): number {
  return process.memoryUsage().heapUsed / 1024 / 1024;
}

test("bench: hot-memories cache heap + re-scan peak", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-bench-"));
  clearMemoryCache();
  try {
    const paths = await generate(memoryDir, FILES);
    const diskBytes = (await Promise.all(paths.map((p) => stat(p)))).reduce((sum, s) => sum + s.size, 0);

    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    bumpMemoryCorpusVersionForDir(memoryDir);

    gc();
    const base = heapMB();
    const scansBefore = hotCacheReadStats.fullScans;
    const t0 = performance.now();
    const first = await storage.readAllMemories();
    const firstMs = performance.now() - t0;
    gc();
    const cacheMB = heapMB() - base;
    if (first.length !== FILES) throw new Error(`first read returned ${first.length}, expected ${FILES}`);

    // Out-of-band edit of ONE file, like a peer process would: rewrite + fresh mtime,
    // then a sentinel bump so the version-keyed cache misses.
    const edited = paths[FILES >> 1];
    await writeFile(edited, (await readFile(edited, "utf8")).replace("Paragraph 0", "PARAGRAPH ZERO"));
    await utimes(edited, new Date(), new Date());
    bumpMemoryCorpusVersionForDir(memoryDir);

    gc();
    const beforeRescan = heapMB();
    let peak = beforeRescan;
    const sampler = setInterval(() => {
      const h = heapMB();
      if (h > peak) peak = h;
    }, 5);
    const t1 = performance.now();
    const second = await storage.readAllMemories();
    const rescanMs = performance.now() - t1;
    clearInterval(sampler);
    gc();
    const steadyMB = heapMB() - base;
    if (second.length !== FILES) throw new Error(`re-scan returned ${second.length}, expected ${FILES}`);

    // Local write path: patches + re-keys the entry, so the next read is a fast hit.
    const scansBeforeWrite = hotCacheReadStats.fullScans;
    await storage.writeMemory("fact", "bench local write probe", { source: "bench" });
    await storage.readAllMemories();
    const localWriteScans = hotCacheReadStats.fullScans - scansBeforeWrite;

    const row = (label: string, v: number | string) => console.log(`${label.padEnd(28)}${v}`);
    row("files", FILES);
    row("corpus on disk (MB)", (diskBytes / 1024 / 1024).toFixed(1));
    row("first scan (s)", (firstMs / 1000).toFixed(2));
    row("cache heap after read (MB)", cacheMB.toFixed(1));
    row("re-scan peak above baseline (MB)", (peak - beforeRescan).toFixed(1));
    row("steady heap after re-scan (MB)", steadyMB.toFixed(1));
    row("re-scan wall (s)", (rescanMs / 1000).toFixed(2));
    row("fullScans total", hotCacheReadStats.fullScans - scansBefore);
    row("validatedHits total", hotCacheReadStats.validatedHits);
    row("scans caused by local write", localWriteScans);
  } finally {
    clearMemoryCache();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
