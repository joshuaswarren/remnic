// node --conditions=remnic-source --import tsx scripts/bench/lcm-queue-dispatch.ts <baseline-checkout>
// The baseline checkout only needs its queue.ts source; the runner needs tsx on PATH.
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LcmWorkQueue } from "../../packages/remnic-core/src/lcm/queue.js";

const baseline = process.argv[2];
assert.ok(baseline, "pass a baseline checkout path");
// SAFETY: the supplied baseline checkout exports the same LcmWorkQueue constructor and options.
const { LcmWorkQueue: BaselineQueue } = (await import(
  pathToFileURL(path.resolve(baseline, "packages/remnic-core/src/lcm/queue.ts")).href
)) as { LcmWorkQueue: typeof LcmWorkQueue };

const sessions = 4_000;
const concurrency = 4;
const rounds = 3;

async function drainOnce(Q: typeof LcmWorkQueue): Promise<number> {
  const queue = new Q({ concurrency, worker: async () => {} });
  const start = performance.now();
  for (let i = 0; i < sessions; i++) queue.enqueue(`session-${i}`);
  await queue.whenIdle();
  return performance.now() - start;
}

async function startOrder(Q: typeof LcmWorkQueue): Promise<string[]> {
  const order: string[] = [];
  const queue = new Q({
    concurrency,
    worker: async (sessionId) => {
      order.push(sessionId);
    },
  });
  for (let i = 0; i < sessions; i++) queue.enqueue(`session-${i}`);
  await queue.whenIdle();
  return order;
}

const expected = await startOrder(BaselineQueue);
assert.equal(expected.length, sessions);
assert.deepEqual(await startOrder(LcmWorkQueue), expected);

const baseSamples: number[] = [];
const headSamples: number[] = [];
const samples = { A: baseSamples, B: headSamples };
const variants = { A: BaselineQueue, B: LcmWorkQueue };
for (let round = 0; round < rounds; round++) {
  const abba = [];
  for (const key of ["A", "B", "B", "A"] as const) {
    const ms = await drainOnce(variants[key]);
    samples[key].push(ms);
    abba.push(Number(ms.toFixed(1)));
  }
  console.log(JSON.stringify({ round: round + 1, abbaMs: abba }));
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
};
const baseMedian = median(baseSamples);
const headMedian = median(headSamples);
console.log(
  JSON.stringify({
    sessions,
    concurrency,
    rounds: rounds * 4,
    baseMedianMs: Number(baseMedian.toFixed(1)),
    headMedianMs: Number(headMedian.toFixed(1)),
    speedup: Number((baseMedian / headMedian).toFixed(1)),
  })
);
