/**
 * Counts the comparison work in Remnic's MMR pass with packed token masks (#4223)
 * and with the token sets they replaced, over snippets that share more or less
 * vocabulary. Three snippet sources, all at the two snippet lengths from the
 * #4223 benchmark table:
 *
 * - sample=uniform: words drawn evenly from `vocabulary` distinct names. The
 *   controlled ablation: vocabulary size is the only variable.
 * - sample=zipf: words drawn by the corpus's real frequency, restricted to its
 *   `vocabulary` most frequent words. Same knob, real word skew.
 * - sample=windows: actual windows cut from the corpus, so real collocations
 *   and repeats are kept. The vocabulary is the book's.
 *
 * Rows and the set baseline live in bench-inputs.mts; check-baseline.mts reuses
 * them to verify the baseline against the pre-#4223 kernel.
 *
 * stdout repeats exactly; timings go to stderr. Run it through run.sh.
 */
import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_TOP_N,
  reorderRecallResultsWithMmr,
} from "../../../packages/remnic-core/src/recall-mmr.js";
import {
  buildRows,
  corpusReceipt,
  HEAD,
  makeResults,
  QUERIES,
  rowRng,
  SEEDS,
  setBaseline,
  time,
  WORDS_PER_SNIPPET,
} from "./bench-inputs.mts";
import type { Result } from "./bench-inputs.mts";

/**
 * Runs the production pass and counts its work on the packed arrays, which hold
 * (word index, mask) pairs: elements allocated to build them, and the steps
 * taken to compare them. Each merge step reads one index from both sides, and
 * each index they share reads both masks.
 */
function countPacked(results: readonly Result[]) {
  let indexReads = 0;
  let maskReads = 0;
  let slots = 0;
  const Original = globalThis.Uint32Array;
  globalThis.Uint32Array = new Proxy(Original, {
    construct: (_target, args) => {
      const length = Number(args[0]);
      slots += length;
      return new Proxy(new Original(length), {
        get(array, key) {
          if (key === "length") return array.length;
          const index = Number(key);
          if (index % 2 === 0) indexReads++;
          else maskReads++;
          return array[index];
        },
      });
    },
  });
  try {
    const { reordered, diversity } = reorderRecallResultsWithMmr(results);
    return {
      order: reordered.map((r) => r.path),
      before: diversity.avgPairwiseSimBefore,
      after: diversity.avgPairwiseSimAfter,
      moved: diversity.headReorderCount,
      steps: indexReads / 2,
      ands: maskReads / 2,
      slots,
    };
  } finally {
    globalThis.Uint32Array = Original;
  }
}
console.log(corpusReceipt());

for (const words of WORDS_PER_SNIPPET) {
  for (const row of buildRows()) {
    let [probes, steps, ands, slots, identical, moved] = [0, 0, 0, 0, 0, 0];
    const inputs: Result[][] = [];
    for (let seed = 0; seed < SEEDS; seed++) {
      const rng = rowRng(row.variant, row.vocabulary, words, seed);
      const seedInputs = Array.from({ length: QUERIES }, () =>
        makeResults(row.snippets(rng, words, DEFAULT_TOP_N)),
      );
      inputs.push(...seedInputs);
      for (const results of seedInputs) {
        const { probes: setProbes, ...expected } = setBaseline(results);
        const packed = countPacked(results);
        const { order, before, after } = packed;
        if (isDeepStrictEqual({ order, before, after }, expected)) identical++;
        probes += setProbes;
        steps += packed.steps;
        ands += packed.ands;
        slots += packed.slots;
        moved += packed.moved;
      }
    }
    console.log(
      `mmr words=${words} sample=${row.label} vocabulary=${row.vocabulary} seeds=${SEEDS} ` +
        `set-probes=${probes} merge-steps=${steps} mask-ands=${ands} mask-slots=${slots} ` +
        `steps-per-probe=${(steps / probes).toFixed(2)} identical=${identical}/${SEEDS * QUERIES} ` +
        `head-moves=${moved}/${SEEDS * QUERIES * HEAD}`,
    );
    console.error(
      `timing words=${words} sample=${row.label} vocabulary=${row.vocabulary} ` +
        `set-ms=${time(inputs, setBaseline)} ` +
        `packed-ms=${time(inputs, (results) => reorderRecallResultsWithMmr(results))}`,
    );
  }
}

