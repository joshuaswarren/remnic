/**
 * node --import tsx scripts/bench/recall-mmr.ts [baseline.mts]
 * Optional paired run: git show origin/main:packages/remnic-core/src/recall-mmr.ts > baseline.mts
 * The MMR module is standalone. Alternate execution order to share machine load.
 */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { reorderRecallResultsWithMmr } from "../../packages/remnic-core/src/recall-mmr.js";

const baseline = process.argv[2];
const implementations = new Map<string, typeof reorderRecallResultsWithMmr>();
if (baseline) {
  const previous = await import(pathToFileURL(baseline).href);
  implementations.set("before", previous.reorderRecallResultsWithMmr);
}
implementations.set("current", reorderRecallResultsWithMmr);

for (const [name, text] of Object.entries({
  short: "Review the schema migration, run tests and check the release notes.",
  long: "The database migration must preserve existing rows. Verify the staging deployment before release. ".repeat(6),
  mixed: "Review: 東京での記録, 사용자 설정, 北京项目; проверка данных — café. ".repeat(4),
})) {
  const results = Array.from({ length: 40 }, (_, i) => ({
    path: `facts/${i}.md`,
    snippet: `Session ${i}: ${text} Project ${i % 7}, task ${i % 13}.`,
    score: 1 - i / 50,
  }));
  const expected = reorderRecallResultsWithMmr(results);
  const samples = new Map<string, number[]>();
  for (const [label, run] of implementations) {
    assert.deepEqual(run(results), expected);
    samples.set(label, []);
  }
  const order = [...implementations];
  for (let round = -20; round < 101; round++) {
    for (const [label, run] of order.reverse()) {
      const start = performance.now();
      for (let i = 0; i < 10; i++) run(results);
      const elapsed = performance.now() - start;
      if (round >= 0) samples.get(label)!.push(elapsed / 10);
    }
  }
  for (const [label, times] of samples) {
    times.sort((a, b) => a - b);
    console.log(`${name} ${label} ms/pass p50=${times[50]!.toFixed(4)} p95=${times[95]!.toFixed(4)}`);
  }
}
