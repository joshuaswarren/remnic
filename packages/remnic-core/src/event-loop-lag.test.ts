import { test } from "node:test";
import assert from "node:assert/strict";

import { startEventLoopLagMonitor } from "./event-loop-lag.js";

test("event-loop lag monitor rejects non-positive intervalMs", () => {
  assert.throws(() => startEventLoopLagMonitor({ intervalMs: 0 }), /intervalMs must be > 0/);
  assert.throws(() => startEventLoopLagMonitor({ intervalMs: -1 }), /intervalMs must be > 0/);
});

test("event-loop lag monitor rejects non-positive thresholdMs", () => {
  assert.throws(() => startEventLoopLagMonitor({ thresholdMs: 0 }), /thresholdMs must be > 0/);
  assert.throws(() => startEventLoopLagMonitor({ thresholdMs: -5 }), /thresholdMs must be > 0/);
});
