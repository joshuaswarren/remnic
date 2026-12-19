import assert from "node:assert/strict";
import test from "node:test";

import {
  RecallFastPath,
  buildRecallFastPathCacheKey,
  recallEnvelopeForCacheKey,
  recallFastPathResultIsCacheable,
} from "./recall-fast-path.js";
import type { EngramAccessRecallResponse } from "./access-service.js";

test("#3836: deadline degradation is fast-path cacheable", () => {
  const degraded = {
    retrievalFailure: {
      reason: "backend_unavailable" as const,
      detail: "qmd:deadline_exceeded (hot qmd enrichment abandoned)",
    },
  } satisfies Pick<EngramAccessRecallResponse, "retrievalFailure">;
  assert.equal(recallFastPathResultIsCacheable(degraded as EngramAccessRecallResponse), true);
  assert.equal(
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

test("extractNonRecoverableBackendReason: unknown model", async () => {
  const { extractNonRecoverableBackendReason } = await import("./local-llm-helpers.js");
  assert.match(
    extractNonRecoverableBackendReason("unknown model jw-core-4b") ?? "",
    /unknown model/i,
  );
});
