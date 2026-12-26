/**
 * Trust-zone read-path benchmark.
 *
 * Arms run the same trust-zone list/search round against the same seeded
 * record store:
 *
 *   - `walk`: the previous per-call sequence, verbatim — listJsonFiles, then
 *     read + JSON.parse + validateTrustZoneRecord for EVERY record file on
 *     EVERY call.
 *
 *   - `cached`: listTrustZoneRecords + searchTrustZoneRecords — the zone walk
 *     stats every record file once and reuses the cached parsed+validated
 *     outcome whenever the census signature (dev:ino:size:mtime:ctime) is
 *     unchanged. A changed file is re-read on its next walk.
 *
 * Rounds interleave walk / cached / cached / walk (ABBA) so cache warmth and
 * clock drift land on both sides evenly. Every round asserts the two arms
 * produce identical records — a win that reads different data is not a win.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-trust-zone-reads.ts
 *        [--records=N] [--reps=N] [--label=NAME]
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { listJsonFiles, readJsonFile } from "../src/json-store.js";
import {
  __resetTrustZoneEntryCacheForTest,
  listTrustZoneRecords,
  recordTrustZoneRecord,
  resolveTrustZoneStoreDir,
  searchTrustZoneRecords,
  validateTrustZoneRecord,
  type TrustZoneRecord,
  type TrustZoneRecordEntry,
} from "../src/trust-zones.js";

interface Options {
  records: number;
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
  const options: Options = { records: 300, reps: 30, label: "run" };
  for (const arg of argv) {
    const [key, ...rest] = arg.replace(/^--/, "").split("=");
    const value = rest.join("=");
    if (key === "records") options.records = positiveInt(key, value, 200_000);
    else if (key === "reps") options.reps = positiveInt(key, value, 10_000);
    else if (key === "label") {
      if (value === "") throw new Error("--label needs a value");
      options.label = value;
    } else {
      throw new Error(`unknown flag --${key}`);
    }
  }
  return options;
}

function seedRecord(i: number): TrustZoneRecord {
  return {
    schemaVersion: 1,
    recordId: `rec-${String(i).padStart(6, "0")}`,
    zone: i % 3 === 0 ? "trusted" : "working",
    recordedAt: "2026-12-20T00:00:00.000Z",
    kind: "memory",
    summary: `payment note ${i} about maru with searchable text`,
    provenance: {
      sourceClass: "tool_output",
      observedAt: "2026-12-20T00:00:00.000Z",
      sourceId: `src-${i}`,
      evidenceHash: `hash-${i}`,
      sessionKey: "sess-bench",
    },
    entityRefs: ["person:maru"],
    tags: [`tag-${i % 8}`],
  };
}

// The previous per-call read sequence, verbatim: walk the store, then read +
// parse + validate every record file.
async function walkEntries(memoryDir: string): Promise<{
  entries: TrustZoneRecordEntry[];
  invalidRecords: Array<{ path: string; error: string }>;
}> {
  const rootDir = resolveTrustZoneStoreDir(memoryDir);
  const files = await listJsonFiles(path.join(rootDir, "zones"));
  const entries: TrustZoneRecordEntry[] = [];
  const invalidRecords: Array<{ path: string; error: string }> = [];
  for (const filePath of files) {
    try {
      entries.push({ filePath, record: validateTrustZoneRecord(await readJsonFile(filePath)) });
    } catch (error) {
      invalidRecords.push({ path: filePath, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { entries, invalidRecords };
}

async function walkRound(memoryDir: string): Promise<unknown> {
  const { entries } = await walkEntries(memoryDir);
  // The public list surface's allRecords is the same full, walk-ordered set.
  return { total: entries.length, ids: entries.map((entry) => entry.record.recordId) };
}

async function cachedRound(memoryDir: string): Promise<unknown> {
  const listed = await listTrustZoneRecords({ memoryDir, limit: 25 });
  const found = await searchTrustZoneRecords({ memoryDir, query: "payment maru searchable", maxResults: 25 });
  void found.length; // exercises the scored path over the same cached entries
  return { total: listed.allRecords.length, ids: listed.allRecords.map((record) => record.recordId) };
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), `remnic-tz-bench-${options.label}-`));
  try {
    for (let i = 0; i < options.records; i++) {
      await recordTrustZoneRecord({ memoryDir, record: seedRecord(i) });
    }
    console.log(`corpus: ${options.records} trust-zone records, label=${options.label}`);

    const times: Record<"walk" | "cached", number[]> = { walk: [], cached: [] };
    let expected: unknown = null;
    for (let rep = 0; rep < options.reps; rep++) {
      for (const arm of ["walk", "cached", "cached", "walk"] as const) {
        const t0 = performance.now();
        const got = arm === "walk" ? await walkRound(memoryDir) : await cachedRound(memoryDir);
        times[arm].push(performance.now() - t0);
        if (expected === null) expected = got;
        if (JSON.stringify(got) !== JSON.stringify(expected)) {
          throw new Error(`${arm} output diverged from reference`);
        }
      }
    }
    const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const a = median(times.walk);
    const b = median(times.cached);
    console.log(`walk   : ${a.toFixed(1)} ms median / round`);
    console.log(`cached : ${b.toFixed(1)} ms median / round`);
    console.log(`speedup: ${(a / b).toFixed(2)}x`);
    return 0;
  } finally {
    __resetTrustZoneEntryCacheForTest();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

await main().then((code) => process.exit(code));
