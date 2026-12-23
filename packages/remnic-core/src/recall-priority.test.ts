import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { RecallPriority, asRunningRecall } from "./recall-priority.js";

/** True when `promise` settles within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([promise.then(() => true), sleep(ms, false)]);
}

test("work goes on at once when no recall is running", async () => {
  const startedAt = performance.now();
  for (let i = 0; i < 1000; i++) await new RecallPriority().giveWay();
  assert.ok(performance.now() - startedAt < 500);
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
  assert.equal(await settlesWithin(work, 1_000), true);
});

test("a failed recall no longer counts as running", async () => {
  await assert.rejects(asRunningRecall(async () => { throw new Error("recall failed"); }), /recall failed/);
  assert.equal(await settlesWithin(new RecallPriority(60_000, 60_000).giveWay(), 1_000), true);
});

test("a recall that waits for the work itself is not blocked for long", async () => {
  const priority = new RecallPriority(20, 60_000);
  const answer = await asRunningRecall(async () => {
    await priority.giveWay(); // the recall waits for work that gives way to it
    return "answered";
  });
  assert.equal(answer, "answered");
});

test("steady recalls hold the work up only for the total limit", async () => {
  const stop = Promise.withResolvers<void>();
  const recall = asRunningRecall(() => stop.promise);
  const priority = new RecallPriority(10, 40);
  const startedAt = performance.now();
  for (let i = 0; i < 200; i++) await priority.giveWay();
  const tookMs = performance.now() - startedAt;
  stop.resolve();
  await recall;
  assert.ok(tookMs >= 35 && tookMs < 1_000, `200 pauses took ${tookMs} ms`);
});
