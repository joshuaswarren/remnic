import assert from "node:assert/strict";
import test from "node:test";

import { buildRecallFastPathCacheKey, recallEnvelopeForCacheKey } from "./recall-fast-path.js";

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
