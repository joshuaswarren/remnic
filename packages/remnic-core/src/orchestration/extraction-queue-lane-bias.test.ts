import assert from "node:assert/strict";
import test from "node:test";

import { ExtractionQueueCoordinator } from "./extraction-queue-coordinator.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Lane bias (backlog priority + foreground floor): claimed-backlog drain
 * tasks fill every slot past the foreground floor whenever both lanes wait,
 * while live foreground work can never be fully crowded out.
 */

/** One blocked task per enqueue; `started` records which lane began. */
function harness(concurrency: number) {
  const queue = new ExtractionQueueCoordinator(concurrency);
  const started: string[] = [];
  const resolvers = new Map<string, () => void>();
  const enqueue = (lane: "fg" | "bg", tag: string) =>
    queue.enqueue(async () => {
      started.push(tag);
      await new Promise<void>((resolve) => resolvers.set(tag, resolve));
    }, { backlog: lane === "bg" });
  const release = (tag: string) => {
    resolvers.get(tag)?.();
    resolvers.delete(tag);
  };
  const releaseAll = () => {
    for (const tag of [...resolvers.keys()]) release(tag);
  };
  return { queue, started, enqueue, release, releaseAll };
}

test("a dedicated drain worker uses both slots but never overlaps a key", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  queue.useDedicatedDrainWorkerSlots();
  const gate = Promise.withResolvers<void>();
  const started: string[] = [];
  for (const key of ["a", "a", "b", "c"]) {
    queue.enqueue(async () => {
      started.push(key);
      await gate.promise;
    }, { key, backlog: true });
  }
  try {
    await tick();
    assert.deepEqual(started, ["a", "b"]);
    assert.equal(queue.length, 2);
  } finally {
    gate.resolve();
    await queue.waitForIdle();
  }
  assert.deepEqual(started, ["a", "b", "a", "c"]);
});

test("backlog fills every slot past the one-slot foreground floor", async () => {
  const h = harness(4);
  // Interleave lanes on enqueue: selection order, not arrival order, decides.
  h.enqueue("fg", "f1");
  h.enqueue("bg", "b1");
  h.enqueue("fg", "f2");
  h.enqueue("bg", "b2");
  h.enqueue("bg", "b3");
  h.enqueue("bg", "b4");
  h.enqueue("fg", "f3");
  h.enqueue("bg", "b5");
  await tick();
  assert.deepEqual(h.started.sort(), ["b1", "b2", "b3", "f1"],
    "3 backlog + 1 foreground: the floor holds under full backlog pressure");
  // A settling backlog slot refills with backlog, not the waiting foreground.
  h.releaseAll();
  for (let i = 0; i < 20 && h.started.length < 8; i += 1) await tick();
  assert.deepEqual(h.started.sort(), ["b1", "b2", "b3", "b4", "b5", "f1", "f2", "f3"],
    "every queued task settles once released — the bias delays, never drops");
});

test("the foreground floor applies per slot at any concurrency", async () => {
  const h = harness(2);
  h.enqueue("bg", "b1");
  h.enqueue("bg", "b2");
  h.enqueue("bg", "b3");
  h.enqueue("fg", "f1");
  h.enqueue("fg", "f2");
  await tick();
  assert.deepEqual(h.started.sort(), ["b1", "f1"],
    "concurrency 2: one slot to each lane while both wait");
});

test("backlog alone leaves the last slot free for a flush", async () => {
  const h = harness(4);
  h.enqueue("bg", "b1");
  h.enqueue("bg", "b2");
  h.enqueue("bg", "b3");
  h.enqueue("bg", "b4");
  await tick();
  assert.deepEqual(h.started, ["b1", "b2", "b3"],
    "one slot stays open so a fail-closed flush need not preempt");
  // A foreground (flush-path) arrival takes the free slot, not a victim.
  h.enqueue("fg", "f1");
  await tick();
  assert.deepEqual(h.started, ["b1", "b2", "b3", "f1"]);
  // While any foreground runs, backlog may again fill every other slot.
  h.enqueue("bg", "b5");
  await tick();
  assert.deepEqual(h.started, ["b1", "b2", "b3", "f1"],
    "no free slot while all four are armed");
  // Releasing the foreground task must NOT let queued backlog take the
  // freed last slot — the reserve survives foreground completion.
  h.release("f1");
  await tick();
  assert.deepEqual(h.started, ["b1", "b2", "b3", "f1"],
    "the fourth slot stays open after foreground settles");
  h.releaseAll();
});

test("force-flush preemption takes a foreground victim before a backlog one", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const aborted: string[] = [];
  const enqueue = (lane: "fg" | "bg", tag: string) =>
    queue.enqueue(async (preempt) => {
      preempt?.arm(() => aborted.push(tag));
      await new Promise<void>(() => {}); // never settles
    }, { backlog: lane === "bg" });
  enqueue("bg", "b1");
  enqueue("fg", "f1");
  await tick();
  // Both slots armed: the flush has no same-key match and must pick a victim.
  queue.preemptRunning("unrelated-key");
  await tick();
  assert.deepEqual(aborted, ["f1"],
    "the foreground slot dies first — backlog chunk calls survive routine flushes");
});

test("a same-key armed backlog slot still loses to the flush", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const aborted: string[] = [];
  queue.enqueue(async (preempt) => {
    preempt?.arm(() => aborted.push("bg"));
    await new Promise<void>(() => {});
  }, { backlog: true, key: "k1" });
  await tick();
  queue.preemptRunning("k1");
  await tick();
  assert.deepEqual(aborted, ["bg"],
    "same-key correctness beats the lane preference");
});

test("foreground keeps all slots when no backlog work is queued", async () => {
  const h = harness(4);
  h.enqueue("fg", "f1");
  h.enqueue("fg", "f2");
  h.enqueue("fg", "f3");
  await tick();
  assert.deepEqual(h.started, ["f1", "f2", "f3"],
    "foreground-only traffic is unaffected by the lane tag");
  h.releaseAll();
});

test("a front flush starts before queued backlog work", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const started: string[] = [];
  const resolvers = new Map<string, () => void>();
  const enqueue = (tag: string, options?: { backlog?: boolean; front?: boolean; key?: string }) =>
    queue.enqueue(async () => {
      started.push(tag);
      await new Promise<void>((resolve) => resolvers.set(tag, resolve));
    }, options);
  const release = (tag: string) => resolvers.get(tag)?.();
  enqueue("fg", { key: "fg" });
  enqueue("hold", { key: "hold" });
  await tick();
  enqueue("bl", { backlog: true, key: "bl" });
  enqueue("flush", { front: true, key: "flush" });
  // Both slots are full until hold ends. Releasing it is what lets the
  // front flush start; the queued backlog must not take that slot.
  release("hold");
  await tick();
  assert.deepEqual(started, ["fg", "hold", "flush"],
    "front flush must run before queued backlog: actual " + started.join(","));
  for (const tag of [...resolvers.keys()]) release(tag);
});

test("a front flush starts before queued backlog work (CodeRabbit Major, pure-backlog)", async () => {
  const queue = new ExtractionQueueCoordinator(2);
  const started: string[] = [];
  const resolvers = new Map<string, () => void>();
  const enqueue = (tag: string, options?: { backlog?: boolean; front?: boolean; key?: string }) =>
    queue.enqueue(async () => {
      started.push(tag);
      await new Promise<void>((resolve) => resolvers.set(tag, resolve));
    }, options);
  const release = (tag: string) => resolvers.get(tag)?.();
  enqueue("bl", { backlog: true, key: "bl" });
  enqueue("bl2", { backlog: true, key: "bl2" });
  enqueue("bl3", { backlog: true, key: "bl3" });
  await tick();
  // The fail-closed flush lands at the head after the backlog is queued.
  enqueue("flush", { front: true, key: "flush" });
  await tick();
  // The flush must start before queued backlog work even with the foreground
  // floor open (the lane check previously denied the front flag).
  assert.deepEqual(started, ["bl", "flush"],
    "front flush starts ahead of queued backlog work");
  release("bl");
  release("bl2");
  release("flush");
});

test("a front flush takes the free slot instead of killing armed backlog", async () => {
  const queue = new ExtractionQueueCoordinator(4);
  const aborted: string[] = [];
  const started: string[] = [];
  for (const tag of ["b1", "b2", "b3"]) {
    queue.enqueue(async (preempt) => {
      started.push(tag);
      preempt?.arm(() => aborted.push(tag));
      await new Promise<void>(() => {}); // never settles
    }, { backlog: true });
  }
  await tick();
  assert.deepEqual(started, ["b1", "b2", "b3"]);
  // The invariant reserve leaves one slot free; the flush must use it
  // rather than aborting an armed backlog task.
  queue.enqueue(async () => { started.push("flush"); }, { front: true });
  for (let i = 0; i < 10 && !started.includes("flush"); i += 1) await tick();
  assert.deepEqual(aborted, [], "no victim while a free slot exists");
  assert.deepEqual(started, ["b1", "b2", "b3", "flush"], "the flush ran in the reserved slot");
});

test("a front flush beats queued backlog when the foreground floor is met", async () => {
  const h = harness(2);
  h.enqueue("fg", "f1");
  await tick();
  assert.deepEqual(h.started, ["f1"]);
  // Backlog queued first, then a force flush jumps the queue: front
  // priority outranks the backlog preference for ordinary queued tasks.
  h.enqueue("bg", "b1");
  h.queue.enqueue(async () => { h.started.push("flush"); }, { front: true });
  for (let i = 0; i < 10 && !h.started.includes("flush"); i += 1) await tick();
  assert.deepEqual(h.started.slice(0, 2), ["f1", "flush"],
    "the flush wins the second slot over the queued backlog task");
});
