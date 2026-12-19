import assert from "node:assert/strict";
import test from "node:test";

import {
  RecallFastPath,
  buildRecallFastPathCacheKey,
  buildRecallTransportEnvelope,
  recallEnvelopeForCacheKey,
  recallFastPathResultIsCacheable,
  refreshRecallResponseForCacheHit,
} from "./recall-fast-path.js";
import type { EngramAccessRecallResponse } from "./access-service.js";

test("only interactive HTTP recall caps the deadline; explicit graph and debug calls keep theirs", () => {
  const body = { query: "launch port", deadlineMs: 4000 };
  const overlays = { includeLowConfidence: false };
  for (const request of [{ ...body, mode: "graph_mode" as const }, { ...body, includeDebug: true }]) {
    const { recallEnvelope, interactiveRecall } = buildRecallTransportEnvelope(request, undefined, overlays);
    assert.equal(interactiveRecall, false);
    assert.equal(recallEnvelope.deadlineMs, 4000);
  }
  const before = Date.now();
  const { recallEnvelope, interactiveRecall } = buildRecallTransportEnvelope(body, undefined, overlays);
  assert.equal(interactiveRecall, true);
  assert.ok(recallEnvelope.deadlineMs && recallEnvelope.deadlineMs >= before && recallEnvelope.deadlineMs <= Date.now() + 130);
  const cutoff = before - 50;
  const expired = buildRecallTransportEnvelope({ ...body, deadlineMs: cutoff }, undefined, overlays);
  assert.equal(expired.recallEnvelope.deadlineMs, cutoff);
});

test("configured recallStateViews disables the interactive HTTP deadline cap", () => {
  const body = { query: "when did the deploy window change before launch port", deadlineMs: 4000 };
  const enabled = buildRecallTransportEnvelope(body, undefined, { includeLowConfidence: false, recallStateViews: true });
  assert.equal(enabled.interactiveRecall, false);
  assert.equal(enabled.recallEnvelope.deadlineMs, 4000);
});

test("a deadline miss cannot poison the cache, and a concurrent write invalidates the read", () => {
  const fp = new RecallFastPath();
  const turn = fp.beginHttpTurn({
    recallEnvelope: recallEnvelopeForCacheKey({ query: "probe", namespace: "default", mode: "auto" }),
    authenticatedPrincipal: "default",
    sourceConnector: "latency-probe",
  });
  const empty: EngramAccessRecallResponse = {
    query: "probe", namespace: "default", context: "", count: 0, memoryIds: [], results: [],
    fallbackUsed: false, sourcesUsed: [], disclosure: "chunk",
    retrievalFailure: { reason: "backend_unavailable", detail: "qmd:deadline_exceeded" },
  };
  assert.equal(recallFastPathResultIsCacheable(empty), false);
  fp.invalidate();
  fp.storeIfCurrent(turn.key, { ...empty, retrievalFailure: undefined }, turn.generation);
  assert.equal(fp.lookup(turn.key), undefined);
});

test("#3836: recall cache key ignores sessionKey for chunk recalls without codingContext", () => {
  const base = {
    query: "aurora coordination",
    namespace: "joshuawarren",
    mode: "auto" as const,
    topK: 8,
  };
  const a = buildRecallFastPathCacheKey({
    recallEnvelope: recallEnvelopeForCacheKey({
      ...base,
      sessionKey: "pi:uuid-a",
      cwd: "/tmp/a",
    }),
    authenticatedPrincipal: "joshuawarren",
    sourceConnector: "omp",
  });
  const b = buildRecallFastPathCacheKey({
    recallEnvelope: recallEnvelopeForCacheKey({
      ...base,
      sessionKey: "pi:uuid-b",
      cwd: "/tmp/b",
    }),
    authenticatedPrincipal: "joshuawarren",
    sourceConnector: "omp",
  });
  assert.equal(a, b, "hourly probes with new sessionKeys must warm-hit");
});

test("#3836: raw disclosure keeps sessionKey in the cache key", () => {
  const body = {
    query: "q",
    namespace: "n",
    disclosure: "raw" as const,
    sessionKey: "s1",
  };
  const k1 = recallEnvelopeForCacheKey(body);
  const k2 = recallEnvelopeForCacheKey({ ...body, sessionKey: "s2" });
  assert.notEqual(JSON.stringify(k1), JSON.stringify(k2));
});

test("#3841: refreshRecallResponseForCacheHit rewrites sessionKey", () => {
  const cached = {
    query: "q",
    namespace: "n",
    context: "",
    count: 0,
    memoryIds: [],
    results: [],
    fallbackUsed: false,
    sourcesUsed: [],
    disclosure: "chunk" as const,
    sessionKey: "caller-a",
  } satisfies EngramAccessRecallResponse;
  const refreshed = refreshRecallResponseForCacheHit(cached, {
    query: "q",
    namespace: "n",
    sessionKey: "caller-b",
  });
  assert.equal(refreshed.sessionKey, "caller-b");
  const cleared = refreshRecallResponseForCacheHit(cached, { query: "q", namespace: "n" });
  assert.equal(cleared.sessionKey, undefined);
});

test("extractNonRecoverableBackendReason: unknown model", async () => {
  const { extractNonRecoverableBackendReason } = await import("./local-llm-helpers.js");
  assert.match(
    extractNonRecoverableBackendReason("unknown model jw-core-4b") ?? "",
    /unknown model/i,
  );
});
