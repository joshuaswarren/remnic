/**
 * Projection-browse content-search benchmark — the per-row file fallback
 * in `readProjectedMemoryBrowse`'s query branch.
 *
 * A query browse scans every `memory_current` row whose projected fields
 * miss the term and `readFileSync`s the file. The previous path paid one
 * disk read plus a full `toLowerCase` per candidate per QUERY — so a
 * page-turn or a repeated/refined query re-read the whole corpus. The
 * cached path stats each file and serves the lowercased body from an
 * mtime+size-verified LRU map.
 *
 *   - `cold`: `clearLowercasedFileCache()` + one browse — the cost the
 *     old path paid on EVERY call (all file reads, plus one stat per file
 *     for the new path's miss bookkeeping).
 *
 *   - `warm`: one browse with the cache populated — the cost every
 *     subsequent query pays now.
 *
 * Arms alternate per rep so drift lands on both sides evenly. Parity is
 * asserted: cold and warm results must be identical.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-projection-browse-content.ts
 *        [--files=N] [--reps=N]
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";

import {
  clearLowercasedFileCache,
} from "../src/memory-projection-content-cache.js";
import { rebuildMemoryProjection } from "../src/maintenance/rebuild-memory-projection.js";
import { readProjectedMemoryBrowse } from "../src/memory-projection-store.js";
import { StorageManager } from "../src/storage.js";

interface Options {
  files: number;
  reps: number;
}

function parseArgs(): Options {
  const opts: Options = { files: 300, reps: 9 };
  for (const arg of process.argv.slice(2)) {
    const m = /^--(\w+)=(.+)$/.exec(arg);
    if (!m) continue;
    const key = m[1];
    if (key === "files" || key === "reps") opts[key] = Number(m[2]);
  }
  return opts;
}

const opts = parseArgs();
const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proj-bench-"));
try {
  const storage = new StorageManager(dir);
  let state = 0x9e3779b9;
  const rand = (): number => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const VOCAB = Array.from({ length: 200 }, (_, i) => `term${i}`);
  for (let i = 0; i < opts.files; i += 1) {
    const words = Array.from({ length: 400 }, () => VOCAB[Math.floor(rand() * VOCAB.length)]);
    // A needle past the 180-char preview in ~4% of files.
    if (rand() < 0.04) words.push("needleterm");
    await storage.writeMemory("fact", words.join(" "), { source: "bench" });
  }
  await rebuildMemoryProjection({ memoryDir: dir, storage, dryRun: false });

  const options = { limit: 50, offset: 0, query: "needleterm" };
  const time = (fn: () => ReturnType<typeof readProjectedMemoryBrowse>) => {
    const start = performance.now();
    const out = fn();
    return {
      ms: performance.now() - start,
      sig: `${out?.total}|${(out?.memories ?? []).map((m) => m.id).join(",")}`,
    };
  };

  const coldArm = () => {
    clearLowercasedFileCache();
    return time(() => readProjectedMemoryBrowse(dir, options));
  };
  const warmArm = () => time(() => readProjectedMemoryBrowse(dir, options));

  let coldMs = 0;
  let warmMs = 0;
  for (let rep = 0; rep < opts.reps; rep += 1) {
    const first = rep % 2 === 0 ? coldArm() : warmArm();
    const second = rep % 2 === 0 ? warmArm() : coldArm();
    if (rep % 2 === 0) {
      coldMs += first.ms;
      warmMs += second.ms;
    } else {
      warmMs += first.ms;
      coldMs += second.ms;
    }
    if (first.sig !== second.sig) {
      console.error(`PARITY FAIL at rep ${rep}: ${first.sig} vs ${second.sig}`);
      process.exit(1);
    }
  }

  const cold = coldMs / opts.reps;
  const warm = warmMs / opts.reps;
  console.log(`files=${opts.files} reps=${opts.reps}`);
  console.log(`cold (old per-call cost) : ${cold.toFixed(2)} ms/query`);
  console.log(`warm (cached per-call)   : ${warm.toFixed(2)} ms/query`);
  console.log(`repeat-query speedup     : ${(cold / warm).toFixed(2)}x`);
  console.log(
    `5-page turn: old ~${(5 * cold).toFixed(0)}ms vs new ~${(cold + 4 * warm).toFixed(0)}ms`,
  );
} finally {
  clearLowercasedFileCache();
  await rm(dir, { recursive: true, force: true });
}
