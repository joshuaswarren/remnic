import assert from "node:assert/strict";
import test from "node:test";

import { createQmdPhaseWaits, timedQmdPhaseWait } from "./recall-qmd-phase-waits.js";

test("timedQmdPhaseWait records a resolved await's wait and returns its value", async () => {
  const waits = createQmdPhaseWaits();
  const value = await timedQmdPhaseWait(waits, "fetch", Promise.resolve("ok"));
  assert.equal(value, "ok");
  assert.ok(waits.fetch >= 0, "the recorded wait lands in the waits tracker");
});

test("timedQmdPhaseWait records the wait of a rejected await", async () => {
  const waits = createQmdPhaseWaits();
  waits.fetch = -1; // sentinel: anything >= 0 after the run was written by the helper
  const boom = Promise.withResolvers<never>();
  queueMicrotask(() => boom.reject(new Error("aborted at the enrichment deadline")));
  await assert.rejects(
    timedQmdPhaseWait(waits, "fetch", boom.promise),
    /aborted at the enrichment deadline/,
  );
  assert.notEqual(waits.fetch, -1, "a rejected await still reports how long it held the phase");
  assert.ok(waits.fetch >= 0);
});
