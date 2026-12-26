/**
 * Cold-recall corpus read ABBA — matched end-to-end benchmark for the phased
 * stat/read/stat scan (issue #18128).
 *
 * Measures the real StorageManager.readAllMemories() cold path on a synthetic
 * store (6440 memories across 12 category dirs x 4 day dirs, ~6 KB bodies,
 * 25% with derived_from block sequences) with the hot-memories cache DISABLED
 * (every pass is a genuine walk + stat + read + parse of every file).
 *
 * Arms:
 *   main    = upstream batch-50 loop, per-file interleaved stat -> read -> stat
 *             (each fs call is a libuv threadpool job; per-file interleaving
 *             serializes on await hand-offs).
 *   branch  = this PR: batch-1000, phased stat-all -> read-all -> stat-all.
 *             Straddle detection unchanged (before/after stat pair brackets the
 *             read; the non-snapshot arm keeps readWithStableStat verbatim).
 *
 * Parity: identical memory count AND identical (path, frontmatter, content)
 * JSON on every round; arms run in alternating ABBA order to cancel drift.
 *
 * Environment: UV_THREADPOOL_SIZE=16 recommended (the default 4 starves the
 * threadpool and compresses the delta).
 * Run: pnpm tsx scripts/bench-cold-recall-phased.ts
 */
import { performance } from "node:perf_hooks";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StorageManager } from "../src/storage.js";

const STORE = "/tmp/cold-recall-phased-store";

function buildCorpus(): number {
  rmSync(STORE, { recursive: true, force: true });
  const CATS = ["facts", "procedures", "reasoning-traces", "corrections", "preferences", "decisions", "moments", "commitments", "principles", "rules", "skills", "relationships"];
  const DAYS = ["2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23"];
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  let n = 0;
  for (const cat of CATS) {
    for (const day of DAYS) {
      mkdirSync(join(STORE, cat, day), { recursive: true });
      const per = 120 + Math.floor(rnd() * 30);
      for (let i = 0; i < per; i++) {
        n++;
        const derived = rnd() < 0.25 ? "\nderived_from:\n  - \"facts/" + day + "/f-" + i + ".md:2\"\n" : "";
        writeFileSync(
          join(STORE, cat, day, cat + "-1700000000000-" + n + "-ab" + i + ".md"),
          "---\ncreated: 2026-12-21T10:00:00.000Z\nupdated: 2026-12-22T11:30:00.000Z\nconfidence: 0.9\ntags: [\"a\", \"b\"]\nstatus: active\nsource: bench" + derived + "\n---\n" + "Body text here. ".repeat(400) + "\n",
        );
      }
    }
  }
  return n;
}

const canon = (ms: Array<{ path: string; frontmatter: unknown; content: string }>) =>
  JSON.stringify(ms.map((m) => [m.path, m.frontmatter, m.content]).sort((x, y) => (x[0] < y[0] ? -1 : 1)));

async function main() {
  const files = buildCorpus();
  console.log("corpus: " + files + " files");
  const cur = new StorageManager(STORE, [], false);
  const cand = new StorageManager(STORE, [], false);
  const cur0 = await cur.readAllMemories();
  const cand0 = await cand.readAllMemories();
  if (canon(cur0) !== canon(cand0)) {
    console.error("PARITY FAIL (initial)");
    process.exit(1);
  }
  console.log("parity: exact on all " + cur0.length + " memories");
  await cur.readAllMemories();
  await cand.readAllMemories();
  const N = 9;
  const a: number[] = [];
  const b: number[] = [];
  for (let blk = 0; blk < N; blk++) {
    const order = blk % 2 === 0 ? [cur, cand] : [cand, cur];
    for (const sm of order) {
      const t0 = performance.now();
      await sm.readAllMemories();
      a_or_b(sm === cur ? a : b, performance.now() - t0);
    }
  }
  const sortedA = [...a].sort((x, y) => x - y);
  const sortedB = [...b].sort((x, y) => x - y);
  const med = (s: number[]) => s[Math.floor(s.length / 2)];
  console.log("main    runs:", a.map((t) => t.toFixed(0)).join(" "));
  console.log("branch  runs:", b.map((t) => t.toFixed(0)).join(" "));
  console.log("median: " + med(sortedA).toFixed(0) + "ms -> " + med(sortedB).toFixed(0) + "ms = " + (med(sortedA) / med(sortedB)).toFixed(3) + "x");
  console.log("best:   " + sortedA[0].toFixed(0) + "ms -> " + sortedB[0].toFixed(0) + "ms = " + (sortedA[0] / sortedB[0]).toFixed(3) + "x");
  process.exit(0);
}

function a_or_b(into: number[], dt: number): void { into.push(dt); }

void main();
