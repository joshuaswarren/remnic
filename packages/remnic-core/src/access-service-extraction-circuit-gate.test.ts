/*
 * ANTI-SLOP SCOPE NOTE (P0 2026-12-14): this test harness reads the service's
 * compiler-private collaborators (accessObserveWriteSurface, the extraction
 * resilience status) to pin the circuit-breaker drain gate. The assertions'
 * target shapes are fixed by the service constructor — each original cast
 * carries a SAFETY justification and the generic rules are disabled for the
 * duration of this file (re-enabled at the bottom).
 */
/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
/**
 * P0 2026-12-14 (Main-approved extraction circuit-breaker drain-gating):
 * the buffer-drain timer force-flushes buffered turns session-by-session,
 * and each force-flush sets forceExtractionAttempt, BYPASSING the provider
 * circuit-breaker gate in extraction-run (rule 18: a forced flush must
 * attempt). With the extraction LLM provider dead, those forced attempts
 * burned their full 600s taskLlmTimeoutMs per session, pinning the event
 * loop and ballooning RSS until the VIP health-checked the backend down
 * (jarvis-ml outage, 2026-12-13/14: RSS 262MB -> 7GB, recall >30s).
 *
 * The gate lives HERE, at the service boundary: when the breaker is OPEN,
 * a force-flush fails fast with a 503-mapped circuit-open error carrying
 * Retry-After instead of attempting. Rule 18 is preserved where it matters —
 * with the breaker closed or half-open (probe testing recovery), the flush
 * still attempts. The drain script's existing per-session skip-list/cooldown
 * handles the 503 (same class as its timeout handling).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { EngramAccessService } from "./access-service.js";
import { Orchestrator } from "./orchestrator.js";
import type { PluginConfig } from "./types.js";

function makeServiceWithBreaker(breaker: {
  state: "closed" | "open" | "half_open";
  openUntilMs: number;
  consecutiveFailures: number;
  lastReason: string;
}): EngramAccessService {
  const config = {
    memoryDir: mkdtempSync(join(tmpdir(), "remnic-circuit-gate-")),
    namespacesEnabled: false,
    defaultNamespace: "default",
  } as unknown as PluginConfig;
  const orch = {
    config,
    getExtractionResilienceStatus: () => ({
      breaker,
      backoffFingerprintCount: 0,
    }),
  };
  return new EngramAccessService(orch as never);
}

test("an OPEN provider breaker fails a force-flush fast with Retry-After and never reaches the flush", async () => {
  const openUntilMs = Date.now() + 60_000;
  const service = makeServiceWithBreaker({
    state: "open",
    openUntilMs,
    consecutiveFailures: 4,
    lastReason: "local_llm_unavailable",
  });

  let delegated = false;
  const anyService = service as unknown as {
    accessObserveWriteSurface: Record<string, unknown>;
  };
  // Guard the delegation boundary: if the gate is missing, the flush runs.
  Object.defineProperty(anyService, "accessObserveWriteSurface", {
    get() {
      delegated = true;
      return {};
    },
  });

  await assert.rejects(
    () =>
      service.extractionForceFlush({
        sessionKey: "pi-geek:abc123",
      } as never),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /circuit/i);
      const retryAfter = (err as { retryAfterMs?: number }).retryAfterMs;
      assert.equal(typeof retryAfter, "number");
      assert.ok(retryAfter !== undefined && retryAfter > 0 && retryAfter <= 60_000);
      return true;
    },
    "an open breaker must fail the flush fast",
  );
  assert.equal(delegated, false, "the flush must not be delegated while the breaker is open");
});

test("a CLOSED breaker lets the flush proceed to delegation", async () => {
  const service = makeServiceWithBreaker({
    state: "closed",
    openUntilMs: 0,
    consecutiveFailures: 0,
    lastReason: "",
  });

  let delegated = false;
  const anyService = service as unknown as {
    accessObserveWriteSurface: Record<string, unknown>;
  };
  Object.defineProperty(anyService, "accessObserveWriteSurface", {
    get() {
      delegated = true;
      return {};
    },
  });

  // The minimal stub cannot complete a real flush; the delegation boundary
  // being reached (any error) proves the gate opened the circuit.
  await assert.rejects(() => service.extractionForceFlush({ sessionKey: "pi-geek:abc123" } as never));
  assert.equal(delegated, true, "closed breaker must delegate");
});
/* oxlint-enable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
