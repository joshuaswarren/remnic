import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";

import { ExtractionQueueCoordinator } from "./extraction-queue-coordinator.js";

/**
 * Depth bound (#10689). Concurrency caps workers, not depth: when arrivals
 * outpace the drain (a slow LLM), an unbounded FIFO retains every queued
 * task's turn payload — the 2026-12-09 wedge shape (17 GiB heap, GC-thrash
 * at 99% CPU). Past `extractionQueueMaxDepth` a non-front enqueue is
 * refused so the caller settles through the stopped-queue path.
 */
test("enqueue refuses non-front tasks past maxQueueDepth; front always admits", async () => {
  const queue = new ExtractionQueueCoordinator(1, 3);
  let releaseFirst!: () => void;
  const firstDone = new Promise<void>((resolve) => (releaseFirst = resolve));

  assert.equal(queue.enqueue(() => firstDone), true); // runs immediately
  assert.equal(queue.enqueue(async () => {}), true); // queued: 1
  assert.equal(queue.enqueue(async () => {}), true); // queued: 2
  assert.equal(queue.enqueue(async () => {}), true); // queued: 3 = cap
  assert.equal(queue.length, 3);

  // The next ordinary task is refused — the FIFO is at the bound.
  let refusedRan = false;
  assert.equal(
    queue.enqueue(async () => {
      refusedRan = true;
    }),
    false,
  );
  assert.equal(queue.length, 3);

  // Front tasks (fail-closed flushes, preemptions) are the draining work —
  // they must always admit or the bound deadlocks itself.
  assert.equal(queue.enqueue(async () => {}, { front: true }), true);

  releaseFirst();
  assert.equal(await queue.waitForIdle(), true);
  assert.equal(refusedRan, false);
});

test("a full foreground queue leaves one bounded admission for claim-backed recovery", async () => {
  const queue = new ExtractionQueueCoordinator(2, 2);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const started: string[] = [];
  const track = (name: string) => async () => {
    started.push(name);
  };

  assert.equal(queue.enqueue(() => first.promise), true);
  assert.equal(queue.enqueue(() => {
    secondStarted.resolve();
    return second.promise;
  }), true);
  await secondStarted.promise;
  assert.equal(queue.enqueue(track("foreground-1")), true);
  assert.equal(queue.enqueue(track("foreground-2")), true);
  assert.equal(queue.enqueue(track("refused-foreground")), false);

  assert.equal(queue.enqueue(track("claim"), { backlog: true }), true);
  assert.equal(queue.length, 3);
  assert.equal(queue.enqueue(track("refused-claim"), { backlog: true }), false);
  assert.equal(queue.enqueue(track("also-refused")), false);

  first.resolve();
  try {
    // With the second foreground worker still busy, a released slot goes to
    // the admitted claim before the two live entries already waiting.
    await tick();
    assert.equal(started[0], "claim");
  } finally {
    second.resolve();
  }
  assert.equal(await queue.waitForIdle(), true);
  assert.deepEqual(started, ["claim", "foreground-1", "foreground-2"]);
});

test("front overflow does not consume the claim slot or lose front precedence", async () => {
  const queue = new ExtractionQueueCoordinator(1, 1);
  const running = Promise.withResolvers<void>();
  const started: string[] = [];
  const track = (name: string) => async () => {
    started.push(name);
  };

  assert.equal(queue.enqueue(() => running.promise), true);
  assert.equal(queue.enqueue(track("foreground")), true);
  assert.equal(queue.enqueue(track("front"), { front: true }), true);
  assert.equal(queue.enqueue(track("claim"), { backlog: true }), true);
  assert.equal(queue.enqueue(track("refused-claim"), { backlog: true }), false);
  assert.equal(queue.length, 3);

  running.resolve();
  assert.equal(await queue.waitForIdle(), true);
  assert.deepEqual(started, ["front", "claim", "foreground"]);
});

test("a single worker alternates live extraction and queued claims without dropping accepted work", async () => {
  const queue = new ExtractionQueueCoordinator(1, 1);
  const live = Promise.withResolvers<void>();
  const started: string[] = [];

  assert.equal(queue.enqueue(() => live.promise), true);
  assert.equal(queue.enqueue(async () => {
    started.push("foreground");
  }), true);
  assert.equal(queue.enqueue(async () => {
    started.push("claim-1");
    // Model the scheduler refilling the claim admission while live work waits.
    assert.equal(queue.enqueue(async () => {
      started.push("claim-2");
    }, { backlog: true }), true);
  }, { backlog: true }), true);

  live.resolve();
  assert.equal(await queue.waitForIdle(), true);
  assert.deepEqual(started, ["claim-1", "foreground", "claim-2"]);
});

test("depth refusal drains: enqueues succeed again once the queue shrinks", async () => {
  const queue = new ExtractionQueueCoordinator(1, 1);
  let releaseFirst!: () => void;
  const firstDone = new Promise<void>((resolve) => (releaseFirst = resolve));

  assert.equal(queue.enqueue(() => firstDone), true);
  assert.equal(queue.enqueue(async () => {}), true); // fills the cap
  assert.equal(queue.enqueue(async () => {}), false); // refused at cap

  releaseFirst();
  assert.equal(await queue.waitForIdle(), true);

  // After the drain, admission resumes — the bound is backpressure, not a latch.
  let ran = false;
  assert.equal(
    queue.enqueue(async () => {
      ran = true;
    }),
    true,
  );
  assert.equal(await queue.waitForIdle(), true);
  assert.equal(ran, true);
});
