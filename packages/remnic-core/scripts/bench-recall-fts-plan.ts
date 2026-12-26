/**
 * Recall FTS plan-cache benchmark.
 *
 * Times the per-recall cost of the FTS5 candidate pre-filter across K
 * namespace projections — the multi-agent shape. Each arm runs the same
 * `searchRecallFtsPaths` queries over the same seeded stores:
 *
 *   - `uncached`: plan limit 0 — open file, probe `sqlite_master`, compile
 *     the MATCH statement and close on every recall. The pre-change code
 *     did exactly this work.
 *   - `cached`: plan limit 8 — a stat + `BEGIN` + build-id read reuses the
 *     open connection and compiled statement.
 *
 * `opens`/`reuses` come from `recallFtsPlanStats` and prove the structure
 * of each arm; wall time is the measured difference.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-recall-fts-plan.ts
 *        [--namespaces=N] [--memories=N] [--recalls=N] [--label=NAME]
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { rebuildMemoryProjection } from "../src/maintenance/rebuild-memory-projection.js";
import {
  __clearRecallFtsPlansForTest,
  __setRecallFtsPlanLimitForTest,
  recallFtsPlanStats,
  searchRecallFtsPaths,
} from "../src/orchestration/recall-fts-plan.js";
import { parseRecallSearchQuery } from "../src/recall-tokenization.js";
import { StorageManager } from "../src/storage.js";

interface Options {
  namespaces: number;
  memories: number;
  recalls: number;
  label: string;
}

function positiveInt(name: string, value: string | undefined, max: number): number {
  if (value === undefined || value === "") throw new Error(`--${name} needs a value`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`--${name} must be an integer from 1 to ${max}, got "${value}"`);
  }
  return parsed;
}

function parseOptions(argv: string[]): Options {
  const options: Options = { namespaces: 4, memories: 200, recalls: 200, label: "run" };
  for (const arg of argv) {
    const [key, ...rest] = arg.replace(/^--/, "").split("=");
    const value = rest.join("=");
    if (key === "namespaces") options.namespaces = positiveInt(key, value, 1000);
    else if (key === "memories") options.memories = positiveInt(key, value, 1_000_000);
    else if (key === "recalls") options.recalls = positiveInt(key, value, 1_000_000);
    else if (key === "label") {
      if (value === "") throw new Error("--label needs a value");
      options.label = value;
    } else throw new Error(`unknown option --${key}`);
  }
  return options;
}

const QUERIES = ["launch port", "rate limit", "weekly digest", "deploy window", "cache quota", "token budget"];

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const dirs: string[] = [];
  for (let n = 0; n < options.namespaces; n += 1) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-bench-fts-plan-"));
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    for (let i = 0; i < options.memories; i += 1) {
      await storage.writeMemory("fact", `note ${i} in ns${n}: the ${QUERIES[i % QUERIES.length]} is ${1000 + i}.`, {
        source: "bench",
      });
    }
    await rebuildMemoryProjection({ memoryDir: dir, storage, dryRun: false });
    dirs.push(dir);
  }
  const queries = QUERIES.map(parseRecallSearchQuery);

  try {
    for (const [name, limit] of [["uncached", 0], ["cached", 8]] as const) {
      __setRecallFtsPlanLimitForTest(limit);
      __clearRecallFtsPlansForTest();
      const opensBefore = recallFtsPlanStats.opens;
      const reusesBefore = recallFtsPlanStats.reuses;
      let hits = 0;
      const start = process.hrtime.bigint();
      for (let r = 0; r < options.recalls; r += 1) {
        for (const dir of dirs) {
          const paths = searchRecallFtsPaths(dir, queries[r % queries.length], 48);
          if (paths === null) throw new Error("unexpected locked projection in the bench");
          hits += paths.length;
        }
      }
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      const calls = options.recalls * options.namespaces;
      console.log(
        `${name}: ${ms.toFixed(1)} ms for ${calls} recalls ` +
          `(${(ms / calls).toFixed(3)} ms per namespace recall), ` +
          `opens=${recallFtsPlanStats.opens - opensBefore} reuses=${recallFtsPlanStats.reuses - reusesBefore} hits=${hits}`,
      );
    }
  } finally {
    __setRecallFtsPlanLimitForTest(null);
    __clearRecallFtsPlansForTest();
    for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  console.log(`bench-recall-fts-plan ${options.label}: done`);
}

await main();
