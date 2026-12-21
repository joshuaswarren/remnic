import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "@remnic/core";
import { isPlainRecord } from "./index.js";
import { applyWorkerPlaneDefaults } from "./worker.js";

test("worker plane defaults disable the QMD daemon and wearables auto-sync when unset", () => {
  const merged = applyWorkerPlaneDefaults({});
  assert.equal(merged.qmdDaemonEnabled, false);
  assert.deepEqual(merged.wearables, { autoSyncEnabled: false });
  // The defaults survive parseConfig (which would otherwise flip the
  // daemon back on and auto-sync back to its default-on).
  const config = parseConfig(merged);
  assert.equal(config.qmdDaemonEnabled, false);
  assert.equal(config.wearables.autoSyncEnabled, false);
});

test("worker plane defaults preserve explicit opt-ins", () => {
  const merged = applyWorkerPlaneDefaults({
    qmdDaemonEnabled: true,
    wearables: { enabled: true, autoSyncEnabled: true, sources: {} },
  });
  assert.equal(merged.qmdDaemonEnabled, true);
  assert.deepEqual(merged.wearables, { enabled: true, autoSyncEnabled: true, sources: {} });
  const config = parseConfig(merged);
  assert.equal(config.qmdDaemonEnabled, true);
  assert.equal(config.wearables.autoSyncEnabled, true);
});

test("worker plane defaults respect explicit false and non-boolean wearables shapes", () => {
  const merged = applyWorkerPlaneDefaults({
    qmdDaemonEnabled: false,
    wearables: { enabled: true },
  });
  assert.equal(merged.qmdDaemonEnabled, false);
  assert.deepEqual(merged.wearables, { enabled: true, autoSyncEnabled: false });

  const scalar = applyWorkerPlaneDefaults({ wearables: true });
  assert.equal(scalar.wearables, true, "non-object wearables pass through untouched");
});

test("worker plane defaults treat explicit null as unset and round-trip through parseConfig", () => {
  // JSON null used to skip the gate (`null !== undefined`) and then read as
  // enabled inside parseConfig (`null !== false`). It must default off.
  // SAFETY: null is exactly the invalid value under test (the gate must
  // treat it as unset); `as never` is the existing pattern in this file for
  // feeding deliberately invalid values through the typed gate.
  const merged = applyWorkerPlaneDefaults({
    qmdDaemonEnabled: null,
    wearables: null,
  } as never);
  assert.equal(merged.qmdDaemonEnabled, false);
  assert.deepEqual(merged.wearables, { autoSyncEnabled: false });
  const config = parseConfig(merged);
  assert.equal(config.qmdDaemonEnabled, false);
  assert.equal(config.wearables.autoSyncEnabled, false);

  // SAFETY: member-level null is the case under test; `as never` mirrors the
  // invalid-value pattern above so the typed gate accepts the fixture.
  const member = applyWorkerPlaneDefaults({
    wearables: { enabled: true, autoSyncEnabled: null },
  } as never);
  assert.deepEqual(
    isPlainRecord(member.wearables) ? member.wearables.autoSyncEnabled : undefined,
    false,
  );
});

test("worker plane defaults preserve explicit values verbatim, including truthy strings", () => {
  // A truthy string is not `undefined`: the gate must not clobber it
  // to false or hide it from parseConfig's validation.
  const merged = applyWorkerPlaneDefaults({
    // SAFETY: a deliberately invalid config value — the test asserts the
    // gate passes a truthy string through to parseConfig verbatim.
    qmdDaemonEnabled: "yes" as never,
    // SAFETY: same — a truthy string inside a member object must also
    // survive the defaults gate unchanged.
    wearables: { enabled: true, autoSyncEnabled: "yes" as never },
  });
  assert.equal(merged.qmdDaemonEnabled, "yes");
  assert.equal(
    isPlainRecord(merged.wearables) ? merged.wearables.autoSyncEnabled : undefined,
    "yes",
  );
});
