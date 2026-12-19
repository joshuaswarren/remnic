import assert from "node:assert/strict";
import { test } from "node:test";

import { startEventLoopLagMonitor } from "./event-loop-lag.js";

test("event-loop lag monitor rejects non-positive intervalMs", () => {
  assert.throws(() => startEventLoopLagMonitor({ intervalMs: 0 }), /intervalMs must be > 0/);
  assert.throws(() => startEventLoopLagMonitor({ intervalMs: -1 }), /intervalMs must be > 0/);
});

test("event-loop lag monitor rejects non-positive thresholdMs", () => {
  assert.throws(() => startEventLoopLagMonitor({ thresholdMs: 0 }), /thresholdMs must be > 0/);
  assert.throws(() => startEventLoopLagMonitor({ thresholdMs: -5 }), /thresholdMs must be > 0/);
});

test("event-loop lag monitor warns from injected histogram max", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const warnings: number[] = [];
  const stop = startEventLoopLagMonitor({
    intervalMs: 1000,
    thresholdMs: 500,
    readMaxLagMs: () => 1200,
    onLag: (lagMs) => warnings.push(lagMs),
  });
  try {
    t.mock.timers.tick(1000);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0], 1200);
  } finally {
    stop();
    t.mock.timers.reset();
  }
});
