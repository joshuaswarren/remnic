/**
 * Batched projection read benchmark.
 *
 * Two arms, both running the same workload a "traverse N links" navigation
 * request puts on the memory projection:
 *
 *   - TRAVERSE: resolving N memory ids. `sequential` runs the previous
 *     per-id chain (findActiveMemoryById: one SQLite open + table probe +
 *     prepare + close per id, and a directory walk per projection miss).
 *     `batched` runs findActiveMemoriesByIds: one chunked prepared statement
 *     plus shared directory-walk / corpus-read fallbacks.
 *
 *   - ROW UPDATES: a deferred projection-update queue draining N updates in
 *     one transaction. `prepared` reports the statements the drain compiled —
 *     one per queued update before this change, one per SQL shape after.
 *     `per-row` times the previous prepare-per-update loop on a raw
 *     connection for comparison.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-projection-batched-reads.ts
 *        [--ids=N] [--reps=N] [--label=NAME]
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { rebuildMemoryProjection } from "../src/maintenance/rebuild-memory-projection.js";
import {
  applyProjectionRowUpdate,
  projectionRowUpdateStats,
  whenProjectionRowUpdatesSettled,
} from "../src/memory-projection-row-updates.js";
import { getMemoryProjectionPath } from "../src/memory-projection-store.js";
import { openBetterSqlite3 } from "../src/runtime/better-sqlite.js";
import { StorageManager } from "../src/storage.js";
import { findActiveMemoriesByIds, findActiveMemoryById } from "../src/storage/memory-by-id.js";

interface Options {
  ids: number;
  reps: number;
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
  const options: Options = { ids: 64, reps: 3, label: "run" };
  for (const arg of argv) {
    const [key, ...rest] = arg.replace(/^--/, "").split("=");
    const value = rest.join("=");
    if (key === "ids") options.ids = positiveInt(key, value, 100_000);
    else if (key === "reps") options.reps = positiveInt(key, value, 100);
    else if (key === "label") {
      if (value === "") throw new Error("--label needs a value");
      options.label = value;
    } else throw new Error(`unknown option --${key}`);
  }
  return options;
}

function now(): bigint {
  return process.hrtime.bigint();
}

function msSince(start: bigint): number {
  return Number(now() - start) / 1e6;
}

async function seedCorpus(count: number): Promise<{ dir: string; storage: StorageManager; ids: string[] }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-bench-projection-batch-"));
  const storage = new StorageManager(dir);
  await storage.ensureDirectories();
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const { id } = await storage.writeMemory("fact", `bench memory ${i}: the port is ${8000 + i}.`, { source: "bench" });
    ids.push(id);
  }
  await rebuildMemoryProjection({ memoryDir: dir, dryRun: false });
  return { dir, storage, ids };
}

async function benchTraverse(storage: StorageManager, ids: string[], reps: number): Promise<void> {
  let sequentialMs = 0;
  let batchedMs = 0;
  for (let rep = 0; rep < reps; rep += 1) {
    // Cold caches force both arms through the projection probe chain — the
    // hot-cache fast path answers either arm from memory.
    StorageManager.clearAllStaticCaches();
    const t0 = now();
    for (const id of ids) await findActiveMemoryById(storage, id);
    sequentialMs += msSince(t0);

    StorageManager.clearAllStaticCaches();
    const t1 = now();
    const batch = await findActiveMemoriesByIds(storage, ids);
    batchedMs += msSince(t1);

    const found = batch.filter((memory) => memory !== null).length;
    if (found !== ids.length) throw new Error(`batched read resolved ${found}/${ids.length} ids`);
  }
  console.log(
    `traverse arm: sequential ${sequentialMs.toFixed(1)} ms, batched ${batchedMs.toFixed(1)} ms ` +
      `(${ids.length} ids x ${reps} reps, cold cache each rep)`,
  );
}

async function benchRowUpdates(dir: string, ids: string[], reps: number): Promise<void> {
  const dbPath = getMemoryProjectionPath(dir);
  const invalidateRowSql = "UPDATE memory_current SET path_valid = 0 WHERE memory_id = ?";
  const moveRowSql = "UPDATE memory_current SET path_rel = ?, path_valid = ? WHERE memory_id = ?";
  const updates = ids.map((id, i) => ({
    memoryId: id,
    sql: i % 2 === 0 ? invalidateRowSql : moveRowSql,
    params: () => (i % 2 === 0 ? [id] : ["facts/bench.md", 1, id]),
  }));

  let drainMs = 0;
  let prepared = 0;
  for (let rep = 0; rep < reps; rep += 1) {
    // Hold the write lock so every update queues; the drain then applies the
    // whole backlog in one transaction — the path this change batches.
    const holder = openBetterSqlite3(dbPath, { fileMustExist: true });
    holder.exec("BEGIN IMMEDIATE");
    const preparedBefore = projectionRowUpdateStats.preparedStatements;
    for (const update of updates) applyProjectionRowUpdate(dbPath, update.memoryId, update);
    const t0 = now();
    holder.exec("COMMIT");
    holder.close();
    await whenProjectionRowUpdatesSettled();
    drainMs += msSince(t0);
    prepared += projectionRowUpdateStats.preparedStatements - preparedBefore;
  }

  // The previous drain ran this loop verbatim: one prepare per update.
  const raw = openBetterSqlite3(dbPath, { fileMustExist: true });
  const t0 = now();
  raw
    .transaction(() => {
      for (let rep = 0; rep < reps; rep += 1) {
        for (const update of updates) raw.prepare(update.sql).run(...update.params());
      }
    })
    .immediate();
  const perRowMs = msSince(t0);
  raw.close();

  console.log(
    `row-update arm: drain ${drainMs.toFixed(1)} ms with ${prepared} prepared statements, ` +
      `prepare-per-update ${perRowMs.toFixed(1)} ms (${updates.length} updates x ${reps} reps, 2 SQL shapes)`,
  );
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const { dir, storage, ids } = await seedCorpus(options.ids);
  try {
    await benchTraverse(storage, ids, options.reps);
    await benchRowUpdates(dir, ids, options.reps);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  console.log(`bench-projection-batched-reads ${options.label}: done`);
}

await main();
