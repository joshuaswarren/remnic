import assert from "node:assert/strict";
import test from "node:test";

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
