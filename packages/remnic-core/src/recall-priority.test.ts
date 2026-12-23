import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { BackgroundSlice, RecallPriority, asRunningRecall } from "./recall-priority.js";

/** True when `promise` settles within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const timer = new AbortController();
  const timedOut = sleep(ms, false, { signal: timer.signal }).catch(() => false);
  return Promise.race([promise.then(() => true), timedOut]).finally(() => timer.abort());
}

test("work goes on in the same turn when no recall is running", async () => {
  let nextTurn = false;
  setImmediate(() => { nextTurn = true; });
  for (let i = 0; i < 1000; i++) await new RecallPriority().giveWay();
  assert.equal(nextTurn, false);
});

test("work stands still until the last running recall has ended", async () => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const recalls = [asRunningRecall(() => first.promise), asRunningRecall(() => second.promise)];
  const work = new RecallPriority(60_000, 60_000).giveWay();
  first.resolve();
  await recalls[0];
  assert.equal(await settlesWithin(work, 30), false, "one recall is still running");
  second.resolve();
  await recalls[1];
  assert.equal(await settlesWithin(work, 20_000), true);
});

test("a failed recall no longer counts as running", async () => {
  await assert.rejects(asRunningRecall(async () => { throw new Error("recall failed"); }), /recall failed/);
  assert.equal(await settlesWithin(new RecallPriority(60_000, 60_000).giveWay(), 20_000), true);
});

test("a recall that waits for the work itself is not blocked for long", async () => {
  const priority = new RecallPriority(20, 60_000);
  const answer = await asRunningRecall(async () => {
    await priority.giveWay(); // the recall waits for work that gives way to it
    return "answered";
  });
  assert.equal(answer, "answered");
});

test("sliced background work stands still while a recall takes many turns", async () => {
  let done = 0;
  let doneDuringRecall = -1;
  setImmediate(() => void asRunningRecall(async () => {
    const before = done;
    for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
    doneDuringRecall = done - before;
  }));
  const slice = new BackgroundSlice();
  for (; done < 60; done++) {
    if (slice.due()) await slice.pause();
    const until = performance.now() + 2;
    while (performance.now() < until);
  }
  // Taking turns with the recall would do nearly all of the work in 50 turns.
  assert.ok(doneDuringRecall >= 0 && doneDuringRecall < 20, `did ${doneDuringRecall} of 60 during the recall`);
});

test("sliced background work still ends when it is aborted", async () => {
  const abort = new AbortController();
  const slice = new BackgroundSlice(abort.signal);
  abort.abort();
  await assert.rejects(slice.pause());
});

test("steady recalls hold the work up only for the total limit", async () => {
  const stop = Promise.withResolvers<void>();
  const recall = asRunningRecall(() => stop.promise);
  const priority = new RecallPriority(50, 100);
  const startedAt = performance.now();
  for (let i = 0; i < 200; i++) await priority.giveWay();
  const tookMs = performance.now() - startedAt;
  stop.resolve();
  await recall;
  // Without the total limit: 200 waits of 50 ms, 10 s.
  assert.ok(tookMs >= 90 && tookMs < 5_000, `200 pauses took ${tookMs} ms`);
});
