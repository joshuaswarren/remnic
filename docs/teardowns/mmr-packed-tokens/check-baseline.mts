/**
 * One-off receipt for the set baseline in bench-inputs.mts: on the same inputs,
 * it must make the same number of token probes as the kernel #4223 replaced,
 * and produce the same orders and diversity reports as the packed kernel.
 *
 * This loads recall-mmr.ts from c1f668919 — the commit #4223 replaced — out of
 * git history and counts the probes in that kernel's own comparison loop. A CI
 * checkout has no history, so CI does not run this. From the repository root:
 *
 *   node --import tsx docs/teardowns/mmr-packed-tokens/check-baseline.mts
 *
 * Prints one [receipt] line per row and exits nonzero on any mismatch.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DEFAULT_TOP_N, reorderRecallResultsWithMmr } from "../../../packages/remnic-core/src/recall-mmr.js";
import {
  buildRows,
  corpusReceipt,
  HEAD,
  makeResults,
  QUERIES,
  rowRng,
  SEEDS,
  setBaseline,
  WORDS_PER_SNIPPET,
} from "./bench-inputs.mts";

type Result = { path: string; snippet: string; score: number };
const BASE_COMMIT = "c1f668919";

let source: string;
try {
  source = execFileSync("git", ["show", `${BASE_COMMIT}:packages/remnic-core/src/recall-mmr.ts`], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
} catch {
  console.log(`mmr baseline-check skipped: no git history for ${BASE_COMMIT} (shallow checkout)`);
  process.exit(0);
}

// Count exactly the old kernel's token probes by instrumenting its one
// comparison loop. The bridge goes through globalThis because the snapshot is
// loaded as its own module with no other way to reach this file's scope.
const OLD_PROBE_LOOP = "for (const t of ta) if (tb.has(t)) intersection += 1;";
const countEachProbe = "for (const t of ta) { globalThis.__mmrOldProbes++; if (tb.has(t)) intersection += 1; }";
const instrumented = source.replace(OLD_PROBE_LOOP, countEachProbe);
if (instrumented === source) {
  console.error(`probe loop not found in the ${BASE_COMMIT} snapshot; was the kernel rewritten?`);
  process.exit(1);
}

type OldKernel = { reorderRecallResultsWithMmr: typeof reorderRecallResultsWithMmr };
const dir = mkdtempSync(path.join(tmpdir(), "mmr-baseline-"));
const file = path.join(dir, "old-recall-mmr.ts");
writeFileSync(file, instrumented);
const oldKernel: OldKernel = await import(pathToFileURL(file).href);

function countOldKernel(results: readonly Result[]) {
  globalThis.__mmrOldProbes = 0;
  const { reordered, diversity } = oldKernel.reorderRecallResultsWithMmr(results);
  return {
    order: reordered.map((r) => r.path),
    before: diversity.avgPairwiseSimBefore,
    after: diversity.avgPairwiseSimAfter,
    probes: globalThis.__mmrOldProbes,
  };
}

console.log(corpusReceipt());
console.log(`mmr baseline-check commit=${BASE_COMMIT} baseline=setBaseline packed=reorderRecallResultsWithMmr`);

let failures = 0;
let queries = 0;
let [oldProbes, baselineProbes] = [0, 0];
for (const words of WORDS_PER_SNIPPET) {
  for (const row of buildRows()) {
    let [rowOld, rowBaseline, rowMismatches] = [0, 0, 0];
    for (let seed = 0; seed < SEEDS; seed++) {
      const rng = rowRng(row.variant, row.vocabulary, words, seed);
      for (let query = 0; query < QUERIES; query++) {
        const results = makeResults(row.snippets(rng, words, DEFAULT_TOP_N));
        const baseline = setBaseline(results);
        const old = countOldKernel(results);
        queries++;
        rowOld += old.probes;
        rowBaseline += baseline.probes;
        const order = isDeepStrictEqual(old.order, baseline.order);
        const report = isDeepStrictEqual(
          { before: old.before, after: old.after },
          { before: baseline.before, after: baseline.after },
        );
        if (old.probes !== baseline.probes || !order || !report) {
          rowMismatches++;
          console.error(
            `mismatch words=${words} sample=${row.label} vocabulary=${row.vocabulary} ` +
              `seed=${seed} query=${query} old-probes=${old.probes} baseline-probes=${baseline.probes} ` +
              `order=${order} diversity=${report}`,
          );
        }
      }
    }
    failures += rowMismatches;
    oldProbes += rowOld;
    baselineProbes += rowBaseline;
    console.log(
      `mmr baseline-check words=${words} sample=${row.label} vocabulary=${row.vocabulary} ` +
        `old-probes=${rowOld} baseline-probes=${rowBaseline} mismatches=${rowMismatches}/${SEEDS * QUERIES}`,
    );
  }
}

rmSync(dir, { recursive: true, force: true });
if (failures > 0) {
  console.error(`FAIL: ${failures} of ${queries} queries disagree with the ${BASE_COMMIT} kernel`);
  process.exit(1);
}
console.log(
  `mmr baseline-check queries=${queries} old-probes=${oldProbes} ` +
    `baseline-probes=${baselineProbes} mismatches=0`,
);
