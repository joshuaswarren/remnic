/**
 * Force-flush preemption of a RUNNING extraction must be a handled, expected
 * outcome: the flush proceeds, the preempted run is logged once, and nothing
 * becomes an unhandled rejection.
 */
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";

import { type EngramAccessObserveRequest, EngramAccessService } from "./access-service.js";
import { Orchestrator } from "./orchestrator.js";
import {
  makeLifecycleConfig,
  mkTempMemoryDir,
  singleFactResult,
  stubExtraction,
} from "./testing/orchestrator-lite.js";
import { sleep } from "./utils/sleep.js";
import { initLogger, type LoggerBackend } from "./logger.js";
import type { BufferTurn } from "./types.js";

// SAFETY: compile-time literal request; the runtime schema is enforced by
// EngramAccessService.observe.
function observeRequest(): EngramAccessObserveRequest {
  const request = {
    sessionKey: "pi-geek:abc123",
    messages: [{ role: "user", content: "the release train slips to friday" }],
  };
  // SAFETY: compile-time literal; EngramAccessService.observe enforces the
  // request schema at runtime.
  return request as EngramAccessObserveRequest;
}

test("force-flush preempting a running extraction: flush proceeds, no unhandled rejection", async () => {
  const memoryDir = await mkTempMemoryDir("flush-preempt-unhandled");
  const unhandled: unknown[] = [];
  // SAFETY: the spy records whatever Node hands unhandledRejection; it is
  // only collected and compared, never dereferenced.
  const onUnhandled = (reason: Error): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  const orchestrator = new Orchestrator(
    makeLifecycleConfig(memoryDir, {
      extractionQueueConcurrency: 1,
      bufferMaxTurns: 1,
      bufferSaveDebounceMs: 0,
      objectiveStateMemoryEnabled: false,
      objectiveStateSnapshotWritesEnabled: false,
      namespacesEnabled: true,
      defaultNamespace: "default",
      sharedNamespace: "shared",
      namespacePolicies: [{ name: "pi-geek", readPrincipals: ["pi-geek"], writePrincipals: ["pi-geek"] }],
      principalFromSessionKeyMode: "prefix",
      principalFromSessionKeyRules: [{ match: "pi-geek:", principal: "pi-geek" }],
    }),
  );
  const logCalls: Array<{ level: string; msg: string }> = [];
  const backend: LoggerBackend = {
    info: (_m) => {},
    warn: (_m) => {},
    error: (m) => logCalls.push({ level: "error", msg: m }),
    debug: (m) => logCalls.push({ level: "debug", msg: m }),
  };
  initLogger(backend, true);
  try {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    // Call 1 wedges the queue slot (armed, preemptable); later calls are the
    // flush's own retried extraction.
    const calls = stubExtraction(orchestrator, (_turns, call) =>
      call === 1 ? gate.then(() => singleFactResult("wedge fact")) : singleFactResult("flush fact"),
    );

    const service = new EngramAccessService(orchestrator);
    await service.observe(observeRequest());
    // Wait until the background extraction is running (armed).
    while (calls.length < 1) await sleep(10);
    const keys = await orchestrator.buffer.findBufferKeysForSession("pi-geek:abc123");

    // Force-flush: preempts the armed background extraction, then runs the
    // session's own extraction over the turns the preempted run left buffered.
    const response = await service.extractionForceFlush({
      sessionKey: "pi-geek:abc123",
      authenticatedPrincipal: "pi-geek",
      deadlineMs: 10_000,
    });
    assert.equal(response.flushed, true);
    assert.ok(calls.length >= 2, `flush must run the session's extraction (calls=${calls.length})`);

    await orchestrator.waitForExtractionIdle(10_000);
    // Let any stray rejection surface before asserting.
    await sleep(50);
    // The preempted run is EXPECTED: logged exactly once, at debug/info —
    // never at error, and never as an unhandled rejection.
    const errorPreemptLogs = logCalls.filter((c) => c.level === "error" && /preempt|abort/i.test(c.msg));
    assert.deepEqual(
      errorPreemptLogs,
      [],
      `preempted extraction must not log at error; got: ${errorPreemptLogs.map((c) => c.msg).join("; ")}`,
    );
    const preemptLogs = logCalls.filter((c) => c.level !== "error" && /preempt|aborted/i.test(c.msg));
    assert.equal(
      preemptLogs.length,
      1,
      `preempted run must be logged exactly once at debug/info; got: ${preemptLogs.map((c) => c.msg).join("; ")}`,
    );
    assert.deepEqual(
      unhandled,
      [],
      `preempted extraction must be handled; got: ${unhandled.map(String).join("; ")}`,
    );
    assert.deepEqual(orchestrator.buffer.getTurns(keys[0] ?? ""), [], "flush must clear the session buffer");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await orchestrator.destroy().catch(() => {});
    await rm(memoryDir, { recursive: true, force: true }).catch(() => {});
  }
});
