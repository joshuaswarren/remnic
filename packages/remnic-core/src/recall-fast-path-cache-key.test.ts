import assert from "node:assert/strict";
import test from "node:test";

import {
  RecallFastPath,
  buildRecallFastPathCacheKey,
  recallEnvelopeForCacheKey,
  recallFastPathResultIsCacheable,
  refreshRecallResponseForCacheHit,
} from "./recall-fast-path.js";
import type { EngramAccessRecallResponse } from "./access-service.js";
import { MEMORY_CONTEXT_UNAVAILABLE_NOTE } from "./recall-context-composition.js";
import { buildRecallTransportEnvelope } from "./recall-fast-path.js";
import { resolveInteractiveBudgetCeilingMs } from "./orchestration/recall-interactive.js";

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
  assert.ok(recallEnvelope.deadlineMs && recallEnvelope.deadlineMs >= before && recallEnvelope.deadlineMs <= Date.now() + resolveInteractiveBudgetCeilingMs());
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

test("a concurrent write invalidates an in-flight fast-path read", () => {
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
  fp.invalidate();
  fp.storeIfCurrent(turn.key, { ...empty, retrievalFailure: undefined }, turn.generation);
  assert.equal(fp.lookup(turn.key), undefined);
});

test("#3836: invalidatePreservingStableDegraded keeps deadline entries", () => {
  const fp = new RecallFastPath();
  const key = "k";
  const degraded = {
    query: "probe",
    namespace: "joshuawarren",
    context: "",
    count: 0,
    memoryIds: [],
    results: [],
    fallbackUsed: false,
    sourcesUsed: [],
    disclosure: "chunk" as const,
    retrievalFailure: {
      reason: "backend_unavailable" as const,
      detail: "qmd:deadline_exceeded",
    },
  } satisfies EngramAccessRecallResponse;
  fp.storeIfCurrent(key, degraded, 0);
  const success = { ...degraded, retrievalFailure: undefined };
  fp.storeIfCurrent("ok", success, 0);
  fp.invalidatePreservingStableDegraded();
  assert.ok(fp.lookup(key));
  assert.equal(fp.lookup("ok"), undefined);
});

test("#3836: stable degraded results survive mid-flight selective invalidation", () => {
  const fp = new RecallFastPath();
  const parts = {
    recallEnvelope: recallEnvelopeForCacheKey({
      query: "probe",
      namespace: "joshuawarren",
      mode: "auto" as const,
    }),
    authenticatedPrincipal: "joshuawarren",
    sourceConnector: "latency-probe",
  };
  const turn = fp.beginHttpTurn(parts);
  fp.invalidatePreservingStableDegraded();
  const degraded = {
    query: "probe",
    namespace: "joshuawarren",
    context: "",
    count: 0,
    memoryIds: [],
    results: [],
    fallbackUsed: false,
    sourcesUsed: [],
    disclosure: "chunk" as const,
    retrievalFailure: {
      reason: "backend_unavailable" as const,
      detail: "qmd:deadline_exceeded",
    },
  } satisfies EngramAccessRecallResponse;
  fp.storeIfCurrent(turn.key, degraded, turn.generation, turn.hardGeneration);
  // SAFETY: lookup only reads the just-stored map entry.
  assert.ok(fp.lookup(turn.key));
});

test("#3841: in-flight degraded recall cannot repopulate after full invalidation", () => {
  const fp = new RecallFastPath();
  const parts = {
    recallEnvelope: recallEnvelopeForCacheKey({
      query: "probe",
      namespace: "joshuawarren",
      mode: "auto" as const,
    }),
    authenticatedPrincipal: "joshuawarren",
    sourceConnector: "latency-probe",
  };
  const turn = fp.beginHttpTurn(parts);
  fp.invalidate();
  const degraded = {
    query: "probe",
    namespace: "joshuawarren",
    context: "",
    count: 0,
    memoryIds: [],
    results: [],
    fallbackUsed: false,
    sourcesUsed: [],
    disclosure: "chunk" as const,
    retrievalFailure: {
      reason: "backend_unavailable" as const,
      detail: "qmd:deadline_exceeded",
    },
  } satisfies EngramAccessRecallResponse;
  fp.storeIfCurrent(turn.key, degraded, turn.generation, turn.hardGeneration);
  // SAFETY: lookup only reads the map; absence is the contract under test.
  assert.equal(fp.lookup(turn.key), undefined);
});

test("#3841: request-local timeout degradation is not cacheable", () => {
  const degraded = {
    retrievalFailure: {
      reason: "backend_unavailable" as const,
      detail: "timeout",
    },
  } satisfies Pick<EngramAccessRecallResponse, "retrievalFailure">;
  // SAFETY: recallFastPathResultIsCacheable reads only the retrievalFailure field.
  assert.equal(recallFastPathResultIsCacheable(degraded as EngramAccessRecallResponse), false);
});

test("#3841: payload-bearing degraded results do not survive selective invalidation", () => {
  const fp = new RecallFastPath();
  const degradedWithPayload = {
    query: "probe",
    namespace: "joshuawarren",
    context: "partial",
    count: 1,
    memoryIds: ["m1"],
    results: [],
    fallbackUsed: false,
    sourcesUsed: [],
    disclosure: "chunk" as const,
    retrievalFailure: {
      reason: "backend_unavailable" as const,
      detail: "qmd:daemon_timeout",
    },
  } satisfies EngramAccessRecallResponse;
  fp.storeIfCurrent("k", degradedWithPayload, 0);
  // SAFETY: lookup only reads the just-stored map entry.
  assert.ok(fp.lookup("k"));
  fp.invalidatePreservingStableDegraded();
  // SAFETY: lookup only reads the map; absence is the contract under test.
  assert.equal(fp.lookup("k"), undefined);
});

test("#3842: context- and footer-bearing degraded results do not survive selective invalidation", () => {
  const fp = new RecallFastPath();
  const base = {
    query: "probe",
    namespace: "joshuawarren",
    context: "",
    count: 0,
    memoryIds: [],
    results: [],
    fallbackUsed: false,
    sourcesUsed: [],
    disclosure: "chunk" as const,
    retrievalFailure: {
      reason: "backend_unavailable" as const,
      detail: "qmd:deadline_exceeded",
    },
  } satisfies EngramAccessRecallResponse;
  // SAFETY: storeIfCurrent only writes the map entry; the predicate decides
  // what selective invalidation may keep.
  fp.storeIfCurrent("context-only", { ...base, context: "ordinary summary text" }, 0);
  fp.storeIfCurrent("footer-only", {
    ...base,
    contextComposition: { context: "", footer: "curiosity footer" },
  }, 0);
  fp.storeIfCurrent("mixed-outer-context", {
    ...base,
    context: "sample summary",
    contextComposition: { context: "" },
  }, 0);
  fp.storeIfCurrent("mixed-inner-context", {
    ...base,
    context: "",
    contextComposition: { context: "sample summary" },
  }, 0);
  fp.storeIfCurrent("missing-note", {
    ...base,
    context: MEMORY_CONTEXT_UNAVAILABLE_NOTE,
    contextComposition: {
      context: MEMORY_CONTEXT_UNAVAILABLE_NOTE,
      degradation: { state: "missing", reason: "backend-unavailable", detail: "qmd:deadline_exceeded" },
    },
  }, 0);
  fp.invalidatePreservingStableDegraded();
  // SAFETY: lookup only reads the map; presence/absence is the contract under test.
  assert.equal(fp.lookup("context-only"), undefined);
  assert.equal(fp.lookup("footer-only"), undefined);
  assert.equal(fp.lookup("mixed-outer-context"), undefined);
  assert.equal(fp.lookup("mixed-inner-context"), undefined);
  assert.ok(fp.lookup("missing-note"));
});

test("#3836: deadline degradation is fast-path cacheable", () => {
  const degraded = {
    retrievalFailure: {
      reason: "backend_unavailable" as const,
      detail: "qmd:deadline_exceeded (hot qmd enrichment abandoned)",
    },
  } satisfies Pick<EngramAccessRecallResponse, "retrievalFailure">;
  // SAFETY: recallFastPathResultIsCacheable reads only the retrievalFailure field.
  assert.equal(recallFastPathResultIsCacheable(degraded as EngramAccessRecallResponse), true);
  assert.equal(
    // SAFETY: recallFastPathResultIsCacheable reads only the retrievalFailure field.
    recallFastPathResultIsCacheable({
      ...degraded,
      retrievalFailure: { reason: "backend_unavailable", detail: "qmd:search_error (corrupt index)" },
    } as EngramAccessRecallResponse),
    false,
  );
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

test("interactive ceiling follows REMNIC_RECALL_* env overrides with the 130 ms floor", () => {
  const setEnv = (qmd: string | undefined, local: string | undefined) => {
    if (qmd === undefined) delete process.env.REMNIC_RECALL_QMD_MS;
    else process.env.REMNIC_RECALL_QMD_MS = qmd;
    if (local === undefined) delete process.env.REMNIC_RECALL_LOCAL_READ_MS;
    else process.env.REMNIC_RECALL_LOCAL_READ_MS = local;
  };
  const prevQmd = process.env.REMNIC_RECALL_QMD_MS;
  const prevLocal = process.env.REMNIC_RECALL_LOCAL_READ_MS;
  try {
    setEnv("500", "300");
    assert.equal(resolveInteractiveBudgetCeilingMs(), 800);
    setEnv("1", "1");
    assert.equal(resolveInteractiveBudgetCeilingMs(), 130);
    setEnv("not-a-number", undefined);
    assert.equal(resolveInteractiveBudgetCeilingMs(), 650);
  } finally {
    setEnv(prevQmd, prevLocal);
  }
  const before = Date.now();
  const { recallEnvelope, interactiveRecall } = buildRecallTransportEnvelope(
    { query: "launch port", deadlineMs: 4000 },
    undefined,
    { includeLowConfidence: false },
  );
  assert.equal(interactiveRecall, true);
  const ceiling = resolveInteractiveBudgetCeilingMs();
  assert.ok(recallEnvelope.deadlineMs !== undefined);
  const deadline: number = recallEnvelope.deadlineMs;
  assert.ok(deadline >= before && deadline <= Date.now() + ceiling);
  assert.ok(deadline > before + ceiling - 10);
});
