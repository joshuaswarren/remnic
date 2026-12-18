/**
 * Replica gate for background consolidation (#3833).
 *
 * A failover replica that runs the post-extraction consolidation pass deletes
 * TTL-expired facts on its own; converge then sees a unilateral delete against
 * the primary. `consolidationEnabled: false` keeps the replica from scheduling
 * that pass at all, so retention stays a primary decision.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";

import { parseConfig } from "../config.js";
import { MaintenanceScheduler } from "./maintenance.js";
import type { PluginConfig } from "../types.js";
import type { NamespaceCatalog } from "../namespaces/catalog.js";
import type { NamespaceSearchRouter } from "../namespaces/search.js";

function buildScheduler(config: PluginConfig): MaintenanceScheduler {
  return new MaintenanceScheduler({
    config,
    // SAFETY: consolidation scheduling never touches the QMD backend.
    getQmd: () => ({ isAvailable: () => false }) as never,
    // SAFETY: unused while only consolidation is scheduled.
    namespaceSearchRouter: {} as NamespaceSearchRouter,
    // SAFETY: unused while only consolidation is scheduled.
    namespaceCatalog: {} as NamespaceCatalog,
  });
}

/** Parsed defaults plus the cadence the tests count on. */
function gateConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
  return {
    ...parseConfig({}),
    consolidationRequireNonZeroExtraction: true,
    consolidateEveryN: 2,
    consolidationMinIntervalMs: 0,
    ...overrides,
  };
}

test("a primary schedules background consolidation after the extraction count", async () => {
  let runs = 0;
  const scheduler = buildScheduler(gateConfig());
  try {
    scheduler.maybeScheduleConsolidation(true, async () => {
      runs += 1;
    });
    assert.equal(scheduler.isConsolidationInFlight(), false, "one extraction is below consolidateEveryN");
    scheduler.maybeScheduleConsolidation(true, async () => {
      runs += 1;
    });
    assert.equal(scheduler.isConsolidationInFlight(), true, "the second extraction arms the pass");
    await nextTurn();
    assert.equal(runs, 1);
  } finally {
    await scheduler.dispose();
  }
});

test("a failover replica never schedules background consolidation", async () => {
  let runs = 0;
  const scheduler = buildScheduler(gateConfig({ consolidationEnabled: false }));
  try {
    for (let i = 0; i < 6; i += 1) {
      scheduler.maybeScheduleConsolidation(true, async () => {
        runs += 1;
      });
    }
    assert.equal(scheduler.isConsolidationInFlight(), false);
    await nextTurn();
    assert.equal(runs, 0);
  } finally {
    await scheduler.dispose();
  }
});

test("promotion to primary starts from the extraction count at promotion time", async () => {
  // The disabled spell must not bank a backlog that fires one extraction
  // after a replica is promoted.
  let runs = 0;
  const config = gateConfig({ consolidationEnabled: false });
  const scheduler = buildScheduler(config);
  try {
    for (let i = 0; i < 6; i += 1) {
      scheduler.maybeScheduleConsolidation(true, async () => {
        runs += 1;
      });
    }
    await nextTurn();
    assert.equal(runs, 0);
    config.consolidationEnabled = true;
    scheduler.maybeScheduleConsolidation(true, async () => {
      runs += 1;
    });
    assert.equal(scheduler.isConsolidationInFlight(), false, "counting restarts from zero");
    scheduler.maybeScheduleConsolidation(true, async () => {
      runs += 1;
    });
    await nextTurn();
    assert.equal(runs, 1);
  } finally {
    await scheduler.dispose();
  }
});
