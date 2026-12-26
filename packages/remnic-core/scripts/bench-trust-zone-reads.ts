/**
 * Trust-zone read-path benchmark.
 *
 * Arms run the same trust-zone list/search round against the same seeded
 * record store:
 *
 *   - `walk`: the previous per-call cost — the entry cache is cleared before
 *     each public call, so every list/search pays a fresh read + JSON.parse +
 *     validateTrustZoneRecord for EVERY record file.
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

import { __resetTrustZoneEntryCacheForTest } from "../src/trust-zone-entry-cache.js";
import {
  type TrustZoneRecord,
  listTrustZoneRecords,
  recordTrustZoneRecord,
  searchTrustZoneRecords,
} from "../src/trust-zones.js";

interface Options {
  records: number;
  reps: number;
  label: string;
}

interface BenchSearchHit {
  id: string;
  score: number;
  fields: string[];
}

interface BenchRoundResult {
  total: number;
  ids: string[];
  found: BenchSearchHit[];
}

interface BenchTimings {
  walk: number[];
  cached: number[];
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

// Equivalent list+search workload in both arms; the walk arm clears the entry
// cache before each public call, reproducing the pre-PR fresh read+parse+
// validate per call. Outputs — including the scored search hits — feed the
// same equality check.
async function walkRound(memoryDir: string): Promise<BenchRoundResult> {
  __resetTrustZoneEntryCacheForTest();
  const listed = await listTrustZoneRecords({ memoryDir, limit: 25 });
  __resetTrustZoneEntryCacheForTest();
  const found = await searchTrustZoneRecords({ memoryDir, query: "payment maru searchable", maxResults: 25 });
  return {
    total: listed.allRecords.length,
    ids: listed.allRecords.map((record) => record.recordId),
    found: found.map((hit) => ({ id: hit.record.recordId, score: hit.score, fields: hit.matchedFields })),
  };
}

async function cachedRound(memoryDir: string): Promise<BenchRoundResult> {
  const listed = await listTrustZoneRecords({ memoryDir, limit: 25 });
  const found = await searchTrustZoneRecords({ memoryDir, query: "payment maru searchable", maxResults: 25 });
  return {
    total: listed.allRecords.length,
    ids: listed.allRecords.map((record) => record.recordId),
    found: found.map((hit) => ({ id: hit.record.recordId, score: hit.score, fields: hit.matchedFields })),
  };
}

// Hit scores carry a wall-clock recency term (scoreTrustZoneRecord ages each
// record against Date.now()), and the arms run milliseconds apart, so exact
// equality never holds. Ids, matched fields, and scores within 1e-6 still
// prove both arms read the same records.
function assertSameRoundOutput(got: BenchRoundResult, reference: BenchRoundResult, arm: string): void {
  if (got.total !== reference.total || JSON.stringify(got.ids) !== JSON.stringify(reference.ids)) {
    throw new Error(`${arm} listing diverged from reference`);
  }
  if (got.found.length !== reference.found.length) {
    throw new Error(`${arm} search diverged from reference`);
  }
  for (let i = 0; i < got.found.length; i++) {
    const hit = got.found[i];
    const ref = reference.found[i];
    if (
      hit.id !== ref.id ||
      JSON.stringify(hit.fields) !== JSON.stringify(ref.fields) ||
      Math.abs(hit.score - ref.score) > 1e-6
    ) {
      throw new Error(`${arm} search diverged from reference`);
    }
  }
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), `remnic-tz-bench-${options.label}-`));
  try {
    for (let i = 0; i < options.records; i++) {
      await recordTrustZoneRecord({ memoryDir, record: seedRecord(i) });
    }
    console.log(`corpus: ${options.records} trust-zone records, label=${options.label}`);

    const times: BenchTimings = { walk: [], cached: [] };
    let reference: BenchRoundResult | null = null;
    for (let rep = 0; rep < options.reps; rep++) {
      for (const arm of ["walk", "cached", "cached", "walk"] as const) {
        const t0 = performance.now();
        const got = arm === "walk" ? await walkRound(memoryDir) : await cachedRound(memoryDir);
        times[arm].push(performance.now() - t0);
        if (reference === null) reference = got;
        else assertSameRoundOutput(got, reference, arm);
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
