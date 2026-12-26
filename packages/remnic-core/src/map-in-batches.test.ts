import assert from "node:assert/strict";
import { test } from "node:test";

import { mapInBatches } from "./map-in-batches.js";

test("mapInBatches preserves input order across batch boundaries", async () => {
  const items = Array.from({ length: 120 }, (_, i) => i);
  const out = await mapInBatches(items, async (n) => {
    // Later items resolve first so ordering comes from the index, not timing.
    await new Promise((resolve) => setTimeout(resolve, (items.length - n) % 5));
    return n * 2;
  });
  assert.deepEqual(out, items.map((n) => n * 2));
});

test("a rejection waits for in-flight siblings before propagating", async () => {
  let settled = 0;
  const items = Array.from({ length: 6 }, (_, i) => i);
  const started = Date.now();
  await assert.rejects(
    mapInBatches(items, async (n) => {
      if (n === 0) throw new Error("boom");
      await new Promise((resolve) => setTimeout(resolve, 40));
      settled += 1;
      return n;
    }),
    { message: "boom" },
  );
  // All five sibling callbacks in the first batch settled before the error
  // reached the caller — no write can land after the rejection is observed.
  assert.equal(settled, 5);
  assert.ok(Date.now() - started >= 35);
});
