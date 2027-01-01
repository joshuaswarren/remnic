/**
 * Times the MMR pass on the real-text rows and states a verdict. Four versions:
 *
 * - replaced: recall-mmr.ts at c1f668919, the kernel #4223 replaced
 * - merged:   recall-mmr.ts at 2e7b87487, #4223 as merged
 * - sets:     setBaseline, the token sets with today's tokenizer and one cache
 * - current:  recall-mmr.ts in this checkout, the code under test
 *
 * Times are process CPU time. Each round runs every version once, in rotating
 * order, and a speedup is the median of the within-round ratios, so a slow
 * spell hits both sides of a ratio. Run it through `run.sh --time`; it needs
 * git history. Timings vary between runs, so CI does not check them.
 *
 * The verdict compares `current` with `replaced`. It is positive if the lower
 * quartile is above 1 in every row, negative if the upper quartile is below 1
 * in every row, and inconclusive otherwise.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_TOP_N,
  reorderRecallResultsWithMmr,
} from "../../../packages/remnic-core/src/recall-mmr.js";
import {
  buildRows,
  corpusReceipt,
  makeResults,
  QUERIES,
  rowRng,
  SEEDS,
  setBaseline,
  WORDS_PER_SNIPPET,
} from "./bench-inputs.mts";
import type { Result } from "./bench-inputs.mts";

const KERNEL = "packages/remnic-core/src/recall-mmr.ts";
const REPLACED = "c1f6689190672dbca9a41e43b5ea24be0146aee5";
const MERGED = "2e7b874877965c761f0f0eb9007d38388ebc6ee7";
const ROUNDS = 40;
const WARMUP_ROUNDS = 5;

type Kernel = typeof reorderRecallResultsWithMmr;

/** CPU milliseconds per query, one sample per round. */
interface Samples {
  replaced: number[];
  merged: number[];
  sets: number[];
  current: number[];
}
type Version = keyof Samples;
const VERSIONS: readonly Version[] = ["replaced", "merged", "sets", "current"];

const git = (...args: string[]): string =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });

async function kernelAt(dir: string, commit: string): Promise<Kernel> {
  const file = path.join(dir, `recall-mmr-${commit}.ts`);
  writeFileSync(file, git("show", `${commit}:${KERNEL}`));
  return (await import(pathToFileURL(file).href)).reorderRecallResultsWithMmr;
}

function outcome(kernel: Kernel, results: Result[]) {
  const { reordered, diversity } = kernel(results);
  return {
    order: reordered.map((r) => r.path),
    before: diversity.avgPairwiseSimBefore,
    after: diversity.avgPairwiseSimAfter,
  };
}

function quartiles(values: readonly number[]): [number, number, number] {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => {
    const position = (sorted.length - 1) * q;
    const low = Math.floor(position);
    const high = Math.ceil(position);
    return sorted[low]! + (sorted[high]! - sorted[low]!) * (position - low);
  };
  return [at(0.25), at(0.5), at(0.75)];
}

if (git("status", "--porcelain", "--", KERNEL).trim() !== "") {
  throw new Error(`${KERNEL} has uncommitted changes; the commit would not name the tested code`);
}

const dir = mkdtempSync(path.join(tmpdir(), "mmr-time-"));
try {
  const replaced = await kernelAt(dir, REPLACED);
  const merged = await kernelAt(dir, MERGED);
  const versions = {
    replaced: (results: Result[]) => replaced(results),
    merged: (results: Result[]) => merged(results),
    sets: (results: Result[]) => setBaseline(results),
    current: (results: Result[]) => reorderRecallResultsWithMmr(results),
  };

  console.log(`tested commit: ${git("rev-parse", "HEAD").trim()}`);
  console.log(`tested ${KERNEL} blob: ${git("rev-parse", `HEAD:${KERNEL}`).trim()}`);
  console.log(`replaced commit: ${REPLACED}`);
  console.log(`merged commit: ${MERGED}`);
  console.log(corpusReceipt());

  const verdictRanges: [number, number][] = [];
  for (const words of WORDS_PER_SNIPPET) {
    const row = buildRows().find((candidate) => candidate.label === "windows")!;
    const inputs: Result[][] = [];
    for (let seed = 0; seed < SEEDS; seed++) {
      const rng = rowRng(row.variant, row.vocabulary, words, seed);
      for (let query = 0; query < QUERIES; query++) {
        inputs.push(makeResults(row.snippets(rng, words, DEFAULT_TOP_N)));
      }
    }
    for (const results of inputs) {
      const expected = outcome(replaced, results);
      const { probes: _probes, ...sets } = setBaseline(results);
      for (const actual of [outcome(merged, results), outcome(reorderRecallResultsWithMmr, results), sets]) {
        if (!isDeepStrictEqual(actual, expected)) {
          throw new Error(`words=${words}: a version changed the order or the diversity report`);
        }
      }
    }

    const cpuMs: Samples = { replaced: [], merged: [], sets: [], current: [] };
    for (let round = -WARMUP_ROUNDS; round < ROUNDS; round++) {
      for (let i = 0; i < VERSIONS.length; i++) {
        const name = VERSIONS[(i + round + WARMUP_ROUNDS) % VERSIONS.length]!;
        const run = versions[name];
        const start = process.cpuUsage();
        for (const results of inputs) run(results);
        const { user, system } = process.cpuUsage(start);
        if (round >= 0) cpuMs[name].push((user + system) / 1000 / inputs.length);
      }
    }

    const speedup = (from: Version, to: Version): [number, number, number] =>
      quartiles(cpuMs[from].map((ms, round) => ms / cpuMs[to][round]!));
    const medians = VERSIONS.map((name) => `${name}=${quartiles(cpuMs[name])[1].toFixed(3)}`);
    console.log(
      `words=${words} queries=${inputs.length} rounds=${ROUNDS} identical=${inputs.length}/${inputs.length} cpu-ms ${medians.join(" ")}`,
    );
    for (const [from, to] of [
      ["replaced", "merged"],
      ["replaced", "current"],
      ["sets", "current"],
    ] as const) {
      const [low, mid, high] = speedup(from, to);
      console.log(
        `words=${words} speedup ${to}-over-${from}=${mid.toFixed(2)}x (quartiles ${low.toFixed(2)}-${high.toFixed(2)})`,
      );
      if (from === "replaced" && to === "current") verdictRanges.push([low, high]);
    }
  }

  const verdict = verdictRanges.every(([low]) => low > 1)
    ? "positive"
    : verdictRanges.every(([, high]) => high < 1)
      ? "negative"
      : "inconclusive";
  console.log(`verdict: ${verdict} (current against replaced)`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
