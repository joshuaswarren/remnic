import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "@remnic/core";
import { mergeRemnicConfigForServer } from "./index.js";
import { applyWorkerBackgroundPlaneDefaults } from "./worker.js";

test("worker defaults disable the QMD daemon and wearables auto-sync when unset", () => {
  const merged = applyWorkerBackgroundPlaneDefaults({ memoryDir: "/tmp/remnic-worker-test" });
  assert.equal(merged.qmdDaemonEnabled, false);
  assert.deepEqual(merged.wearables, { autoSyncEnabled: false });

  const config = parseConfig(merged);
  assert.equal(config.qmdDaemonEnabled, false);
  assert.equal(config.wearables.autoSyncEnabled, false);
});

test("worker defaults keep explicitly requested daemon and auto-sync", () => {
  const merged = applyWorkerBackgroundPlaneDefaults({
    memoryDir: "/tmp/remnic-worker-test",
    qmdDaemonEnabled: true,
    wearables: { enabled: true, autoSyncEnabled: true, autoSyncDays: 5 },
  });
  assert.equal(merged.qmdDaemonEnabled, true);
  assert.deepEqual(merged.wearables, { enabled: true, autoSyncEnabled: true, autoSyncDays: 5 });

  const config = parseConfig(merged);
  assert.equal(config.qmdDaemonEnabled, true);
  assert.equal(config.wearables.enabled, true);
  assert.equal(config.wearables.autoSyncEnabled, true);
  assert.equal(config.wearables.autoSyncDays, 5);
});

test("worker defaults accept string/number true as an explicit opt-in", () => {
  for (const value of ["true", 1, "1"]) {
    const merged = applyWorkerBackgroundPlaneDefaults({ qmdDaemonEnabled: value });
    assert.equal(merged.qmdDaemonEnabled, true, `qmdDaemonEnabled=${JSON.stringify(value)}`);
  }
  const merged = applyWorkerBackgroundPlaneDefaults({
    wearables: { autoSyncEnabled: "true" },
  });
  assert.deepEqual(merged.wearables, { autoSyncEnabled: true });
});

test("worker defaults keep explicit false and disable unset keys inside wearables", () => {
  const merged = applyWorkerBackgroundPlaneDefaults({
    qmdDaemonEnabled: false,
    wearables: { enabled: true, autoSyncDays: 9, autoSyncDeepDays: 10 },
  });
  assert.equal(merged.qmdDaemonEnabled, false);
  assert.deepEqual(merged.wearables, {
    enabled: true,
    autoSyncDays: 9,
    autoSyncDeepDays: 10,
    autoSyncEnabled: false,
  });

  const config = parseConfig({ memoryDir: "/tmp/remnic-worker-test", ...merged });
  assert.equal(config.wearables.enabled, true);
  assert.equal(config.wearables.autoSyncEnabled, false);
  assert.equal(config.wearables.autoSyncDays, 9);
});

test("worker defaults pass a malformed wearables value through for the parser to reject", () => {
  const merged = applyWorkerBackgroundPlaneDefaults({ wearables: "not-an-object" });
  assert.equal(merged.wearables, "not-an-object");
});

test("worker defaults compose with the server merge (env wins over file)", () => {
  // envRemnic only carries a couple of keys today, but the worker path must
  // keep the merge order before applying its background-plane defaults.
  const merged = mergeRemnicConfigForServer(
    { qmdDaemonEnabled: true, openaiApiKey: "sk-file", wearables: { autoSyncEnabled: true } },
    { openaiApiKey: "sk-env" },
  );
  const workerMerged = applyWorkerBackgroundPlaneDefaults(merged);
  assert.equal(workerMerged.qmdDaemonEnabled, true);
  assert.equal(workerMerged.openaiApiKey, "sk-env");
  assert.deepEqual(workerMerged.wearables, { autoSyncEnabled: true });
});
