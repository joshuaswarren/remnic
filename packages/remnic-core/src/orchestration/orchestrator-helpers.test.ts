import assert from "node:assert/strict";
import test from "node:test";

import { preemptedExtractionError } from "../abort-error.js";
import {
  DEFAULT_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS,
  qmdStartupCollectionCheckTimeoutMs,
  qmdStartupCollectionCheckWithTimeout,
  raceRecallAbort,
  type SearchCollectionState,
} from "./orchestrator-helpers.js";
import {
  qmdStartupCollectionChecksWithTimeout,
  startupDiscoveryWithTimeout,
} from "./startup-collection-checks.js";

test("individual startup collection check aborts and returns unknown when it never settles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const originalTimeout = process.env.REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS;
  const controller = new AbortController();
  const neverSettles = new Promise<SearchCollectionState>(() => undefined);

  try {
    process.env.REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS = "1000";

    const pending = qmdStartupCollectionCheckWithTimeout(
      neverSettles,
      controller,
      "default",
    );
    t.mock.timers.tick(1000);
    const state = await pending;

    assert.equal(state, "unknown");
    assert.equal(controller.signal.aborted, true);
  } finally {
    if (originalTimeout === undefined) delete process.env.REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS;
    else process.env.REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS = originalTimeout;
  }
});

test("startup collection batch falls back to configured namespaces when checks never settle", async () => {
  const neverSettles = new Promise<{ namespace: string; state: SearchCollectionState }>(() => undefined);

  const states = await qmdStartupCollectionChecksWithTimeout(
    [neverSettles],
    ["default", "configured"],
    1,
  );

  assert.deepEqual(states, [
    { namespace: "default", state: "unknown" },
    { namespace: "configured", state: "unknown" },
  ]);
});

test("startup collection batch preserves settled collection states", async () => {
  const states = await qmdStartupCollectionChecksWithTimeout(
    [Promise.resolve({ namespace: "catalog-only", state: "present" as const })],
    ["default"],
    50,
  );

  assert.deepEqual(states, [{ namespace: "catalog-only", state: "present" }]);
});

test("startup collection batch preserves settled states when other checks time out", async () => {
  const neverSettles = new Promise<{ namespace: string; state: SearchCollectionState }>(() => undefined);
  const states = await qmdStartupCollectionChecksWithTimeout(
    [
      Promise.resolve({ namespace: "default", state: "missing" as const }),
      neverSettles,
    ],
    ["default", "dynamic"],
    1,
  );

  assert.deepEqual(states, [
    { namespace: "default", state: "missing" },
    { namespace: "dynamic", state: "unknown" },
  ]);
});

test("generic startup discovery falls back without assuming QMD namespaces", async () => {
  const discovery = await startupDiscoveryWithTimeout(
    () => new Promise<{ records: string[] }>(() => undefined),
    { records: ["configured"] },
    1,
  );

  assert.deepEqual(discovery, {
    value: { records: ["configured"] },
    complete: false,
  });
});

test("generic startup discovery preserves a complete dynamic namespace set", async () => {
  const discovery = await startupDiscoveryWithTimeout(
    async () => ["default", "catalog-only"],
    ["default"],
    50,
  );

  assert.deepEqual(discovery, {
    value: ["default", "catalog-only"],
    complete: true,
  });
});

test("default startup collection check budget is 30s when no env override is set", async (t) => {
  const original = process.env.REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS;
  const originalLegacy = process.env.ENGRAM_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    delete process.env.REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS;
    delete process.env.ENGRAM_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS;
    assert.equal(qmdStartupCollectionCheckTimeoutMs(), 30_000);
    assert.equal(DEFAULT_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS, 30_000);
  } finally {
    if (original !== undefined) process.env.REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS = original;
    if (originalLegacy !== undefined) process.env.ENGRAM_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS = originalLegacy;
  }
});

test("rewarmUnknownQmdCollections re-runs ensure for each unknown namespace in order", async () => {
  const { rewarmUnknownQmdCollections } = await import("./startup-collection-checks.js");
  const calls: string[] = [];
  const results = await rewarmUnknownQmdCollections(
    ["generalist-a", "generalist-b"],
    async (namespace) => {
      calls.push(namespace);
      return "present";
    },
  );
  assert.deepEqual(calls, ["generalist-a", "generalist-b"]);
  assert.deepEqual(results, [
    { namespace: "generalist-a", state: "present" },
    { namespace: "generalist-b", state: "present" },
  ]);
});

test("rewarmUnknownQmdCollections keeps unknown on ensure failure and still warms the rest", async () => {
  const { rewarmUnknownQmdCollections } = await import("./startup-collection-checks.js");
  const calls: string[] = [];
  const results = await rewarmUnknownQmdCollections(
    ["first", "second"],
    async (namespace) => {
      calls.push(namespace);
      if (namespace === "first") throw new Error("backend busy");
      return "present";
    },
  );
  assert.deepEqual(calls, ["first", "second"]);
  assert.deepEqual(results, [
    { namespace: "first", state: "unknown" },
    { namespace: "second", state: "present" },
  ]);
});

test("rewarmUnknownQmdCollections with no unknown namespaces makes no ensure calls", async () => {
  const { rewarmUnknownQmdCollections } = await import("./startup-collection-checks.js");
  let calls = 0;
  const results = await rewarmUnknownQmdCollections([], async () => {
    calls += 1;
    return "present";
  });
  assert.equal(calls, 0);
  assert.deepEqual(results, []);
});

test("rewarmUnknownQmdCollections aborts an in-flight ensure on the per-check timeout", async () => {
  const original = process.env.REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS;
  const originalLegacy = process.env.ENGRAM_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS;
  try {
    process.env.REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS = "1000";
    delete process.env.ENGRAM_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS;
    const { rewarmUnknownQmdCollections } = await import("./startup-collection-checks.js");
    let seenSignal: AbortSignal | undefined;
    const results = await rewarmUnknownQmdCollections(["generalist-a"], (_namespace, checkSignal) => {
      seenSignal = checkSignal;
      const keepAlive = setInterval(() => undefined, 250);
      return new Promise((_resolve, reject) => {
        checkSignal.addEventListener("abort", () => {
          clearInterval(keepAlive);
          reject(new Error("aborted"));
        }, { once: true });
      });
    });
    assert.equal(
      seenSignal?.aborted,
      true,
      "the per-check timeout must reach the in-flight ensure's signal",
    );
    assert.deepEqual(results, [{ namespace: "generalist-a", state: "unknown" }]);
  } finally {
    if (original !== undefined) process.env.REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS = original;
    else delete process.env.REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS;
    if (originalLegacy !== undefined) process.env.ENGRAM_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS = originalLegacy;
  }
});

test("raceRecallAbort with an already-aborted signal handles the already-started promise", async () => {
  const unhandled: Error[] = [];
  const onUnhandled = (reason: Error): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    // A force-flush preemption aborted the run's signal; the operation the
    // caller already started (extract()/loadMeta()) rejects with that reason.
    const controller = new AbortController();
    controller.abort(preemptedExtractionError());
    const started = Promise.withResolvers<never>();
    await assert.rejects(
      raceRecallAbort(started.promise, controller.signal, "extraction aborted (during_extract)"),
      (err: Error) => err.name === "AbortError" && err.message === "extraction aborted (during_extract)",
    );
    started.reject(controller.signal.reason);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(unhandled, [], "the abandoned promise must not become an unhandledRejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
