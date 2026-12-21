import assert from "node:assert/strict";
import test from "node:test";

import { RerankCache } from "./rerank.js";
import { rerankCloudOrNoop } from "./rerank-cloud.js";

interface FakeFetchCall {
  url: Parameters<typeof fetch>[0];
  init: RequestInit | undefined;
}

interface FakeRerankBody {
  model?: string;
  query: string;
  documents: string[];
  top_n: number;
}

interface FakeRerankResponseBody {
  results?: unknown;
  error?: string;
}

function jsonResponse(body: FakeRerankResponseBody, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch(
  handler: (input: Parameters<typeof fetch>[0], init: RequestInit | undefined) => Response | Promise<Response>,
) {
  const calls: FakeFetchCall[] = [];
  // SAFETY: test double narrows fetch's overloads to the (input, init) call
  // shape rerankCloudOrNoop actually issues; no Request/Response ctor needed.
  const impl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls.push({ url: input, init });
    return handler(input, init);
  }) as typeof fetch;
  return { impl, calls };
}

const baseOpts = {
  query: "which file holds the retry logic?",
  candidates: [
    { id: "ns|a.md", snippet: "alpha snippet" },
    { id: "ns|b.md", snippet: "beta snippet" },
    { id: "ns|c.md", snippet: "gamma snippet" },
  ],
  enabled: true,
  url: "https://rerank.example.invalid/v1/rerank",
  timeoutMs: 8000,
  maxCandidates: 20,
  cacheEnabled: true,
  cacheTtlMs: 60000,
};

test("disabled provider returns null without a request", async () => {
  const { impl, calls } = fakeFetch(() => jsonResponse({ results: [] }));
  const out = await rerankCloudOrNoop({ ...baseOpts, enabled: false, fetchImpl: impl });
  assert.equal(out, null);
  assert.equal(calls.length, 0);
});

test("unset url is a no-op without a request", async () => {
  const { impl, calls } = fakeFetch(() => jsonResponse({ results: [] }));
  const out = await rerankCloudOrNoop({ ...baseOpts, url: undefined, fetchImpl: impl });
  assert.equal(out, null);
  assert.equal(calls.length, 0);
});

test("happy path: one POST with /v1/rerank body, results reordered", async () => {
  const { impl, calls } = fakeFetch((_input, init) => {
    // SAFETY: init.body is the JSON string rerankCloudOrNoop serialized; the
    // asserted fields below are the ones the wire contract defines.
    const body = JSON.parse(String(init?.body)) as FakeRerankBody;
    assert.equal(body.query, baseOpts.query);
    assert.deepEqual(body.documents, ["alpha snippet", "beta snippet", "gamma snippet"]);
    assert.equal(body.top_n, 3);
    assert.equal(body.model, "jina-reranker-v2");
    return jsonResponse({
      results: [
        { index: 2, relevance_score: 0.9 },
        { index: 0, relevance_score: 0.4 },
        { index: 1, relevance_score: 0.1 },
      ],
    });
  });
  const out = await rerankCloudOrNoop({ ...baseOpts, model: "jina-reranker-v2", fetchImpl: impl });
  assert.deepEqual(out, ["ns|c.md", "ns|a.md", "ns|b.md"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, baseOpts.url);
  assert.equal(calls[0].init?.method, "POST");
});

test("omitted candidates keep original order at the tail", async () => {
  const { impl } = fakeFetch(() =>
    jsonResponse({ results: [{ index: 1, relevance_score: 0.95 }] }),
  );
  const out = await rerankCloudOrNoop({ ...baseOpts, fetchImpl: impl });
  assert.deepEqual(out, ["ns|b.md", "ns|a.md", "ns|c.md"]);
});

test("relevanceScore (camelCase) is tolerated", async () => {
  const { impl } = fakeFetch(() =>
    jsonResponse({ results: [{ index: 2, relevanceScore: 0.7 }] }),
  );
  const out = await rerankCloudOrNoop({ ...baseOpts, fetchImpl: impl });
  assert.deepEqual(out, ["ns|c.md", "ns|a.md", "ns|b.md"]);
});

test("non-2xx response fails open", async () => {
  const { impl } = fakeFetch(() => jsonResponse({ error: "boom" }, 500));
  const out = await rerankCloudOrNoop({ ...baseOpts, fetchImpl: impl });
  assert.equal(out, null);
});

test("network error fails open", async () => {
  const { impl } = fakeFetch(() => Promise.reject(new Error("ECONNREFUSED")));
  const out = await rerankCloudOrNoop({ ...baseOpts, fetchImpl: impl });
  assert.equal(out, null);
});

test("malformed payload fails open", async () => {
  const { impl } = fakeFetch(() => jsonResponse({ results: "not-an-array" }));
  assert.equal(await rerankCloudOrNoop({ ...baseOpts, fetchImpl: impl }), null);

  const { impl: impl2 } = fakeFetch(() =>
    jsonResponse({ results: [{ index: "x", relevance_score: "y" }] }),
  );
  assert.equal(await rerankCloudOrNoop({ ...baseOpts, fetchImpl: impl2 }), null);

  const { impl: impl3 } = fakeFetch(() => jsonResponse({ results: [] }));
  assert.equal(await rerankCloudOrNoop({ ...baseOpts, fetchImpl: impl3 }), null);

  // HTTP 200 with a `null` JSON body: res.json() resolves to null and the
  // mapper must fail open rather than throw on `.results` access.
  const { impl: impl4 } = fakeFetch(
    () => new Response("null", { status: 200, headers: { "content-type": "application/json" } }),
  );
  assert.equal(await rerankCloudOrNoop({ ...baseOpts, fetchImpl: impl4 }), null);
});

test("out-of-range and duplicate indices are skipped", async () => {
  const { impl } = fakeFetch(() =>
    jsonResponse({
      results: [
        { index: 99, relevance_score: 1 },
        { index: -1, relevance_score: 1 },
        { index: 1, relevance_score: 0.8 },
        { index: 1, relevance_score: 0.9 },
      ],
    }),
  );
  const out = await rerankCloudOrNoop({ ...baseOpts, fetchImpl: impl });
  assert.deepEqual(out, ["ns|b.md", "ns|a.md", "ns|c.md"]);
});

test("single candidate returns its id without a request", async () => {
  const { impl, calls } = fakeFetch(() => jsonResponse({ results: [] }));
  const out = await rerankCloudOrNoop({
    ...baseOpts,
    candidates: [{ id: "only", snippet: "s" }],
    fetchImpl: impl,
  });
  assert.deepEqual(out, ["only"]);
  assert.equal(calls.length, 0);
});

test("maxCandidates truncates the batch sent and returned", async () => {
  const { impl, calls } = fakeFetch((_input, init) => {
    // SAFETY: init.body is the JSON string rerankCloudOrNoop serialized.
    const body = JSON.parse(String(init?.body)) as FakeRerankBody;
    assert.equal(body.documents.length, 2);
    return jsonResponse({ results: [{ index: 1, relevance_score: 1 }] });
  });
  const out = await rerankCloudOrNoop({ ...baseOpts, maxCandidates: 2, fetchImpl: impl });
  assert.deepEqual(out, ["ns|b.md", "ns|a.md"]);
  assert.equal(calls.length, 1);
});

test("authorization header comes from the named env var", async (t) => {
  const envName = "REMNIC_TEST_RERANK_CLOUD_KEY_3867";
  process.env[envName] = "sekret-token";
  t.after(() => {
    delete process.env[envName];
  });
  const { impl, calls } = fakeFetch(() => jsonResponse({ results: [{ index: 0, relevance_score: 1 }] }));
  await rerankCloudOrNoop({ ...baseOpts, apiKeyEnv: envName, fetchImpl: impl });
  // SAFETY: init.headers is the {content-type, authorization?} literal
  // rerankCloudOrNoop builds; fetch was never invoked so no Headers coercion.
  const headers = calls[0].init?.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer sekret-token");

  // Unset env var → no authorization header.
  const { impl: impl2, calls: calls2 } = fakeFetch(() =>
    jsonResponse({ results: [{ index: 0, relevance_score: 1 }] }),
  );
  await rerankCloudOrNoop({ ...baseOpts, apiKeyEnv: "REMNIC_TEST_UNSET_3867", fetchImpl: impl2 });
  // SAFETY: same literal-header invariant as above.
  const headers2 = calls2[0].init?.headers as Record<string, string>;
  assert.equal(headers2.authorization, undefined);
});

test("cache hit skips the HTTP call; only successful rankings are cached", async () => {
  const cache = new RerankCache();
  const { impl, calls } = fakeFetch(() =>
    jsonResponse({ results: [{ index: 1, relevance_score: 1 }] }),
  );
  const first = await rerankCloudOrNoop({ ...baseOpts, cache, fetchImpl: impl });
  assert.deepEqual(first, ["ns|b.md", "ns|a.md", "ns|c.md"]);
  assert.equal(calls.length, 1);
  const second = await rerankCloudOrNoop({ ...baseOpts, cache, fetchImpl: impl });
  assert.deepEqual(second, first);
  assert.equal(calls.length, 1, "cached ranking must not refetch");

  // Failure is not cached.
  const cache2 = new RerankCache();
  const { impl: badImpl, calls: badCalls } = fakeFetch(() => jsonResponse({}, 503));
  assert.equal(await rerankCloudOrNoop({ ...baseOpts, cache: cache2, fetchImpl: badImpl }), null);
  const { impl: goodImpl } = fakeFetch(() =>
    jsonResponse({ results: [{ index: 2, relevance_score: 1 }] }),
  );
  const recovered = await rerankCloudOrNoop({ ...baseOpts, cache: cache2, fetchImpl: goodImpl });
  assert.deepEqual(recovered, ["ns|c.md", "ns|a.md", "ns|b.md"]);
  assert.equal(badCalls.length, 1);
});

test("caller signal aborts the in-flight request and fails open", async () => {
  const controller = new AbortController();
  let sawSignal: AbortSignal | null | undefined;
  const { impl } = fakeFetch((_input, init) => {
    sawSignal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("The operation was aborted.", "AbortError")),
      );
    });
  });
  const pending = rerankCloudOrNoop({
    ...baseOpts,
    fetchImpl: impl,
    signal: controller.signal,
  });
  controller.abort();
  // The fetch invocation is synchronous, so the composed signal must already
  // read aborted — this separates caller cancellation from the 2.5s timeout.
  assert.equal(sawSignal?.aborted, true, "caller abort must reach the composed signal");
  assert.equal(await pending, null);
  assert.ok(sawSignal instanceof AbortSignal, "fetch must receive a composed abort signal");
});

test("remote http endpoints are refused before any request; loopback http is allowed", async () => {
  const { impl, calls } = fakeFetch(() =>
    jsonResponse({ results: [{ index: 0, relevance_score: 1 }] }),
  );
  for (const url of [
    "http://rerank.example.invalid/v1/rerank",
    "http://10.0.0.5:8080/v1/rerank",
    "ftp://rerank.example.invalid/v1/rerank",
    "not-a-url",
    // A hostname that merely starts with "127." is not the 127/8 loopback
    // literal; it must not bypass the HTTPS requirement.
    "http://127.evil.com/v1/rerank",
    "http://127.0.0.1.evil.com:8080/v1/rerank",
    "http://1270.0.0.1/v1/rerank",
  ]) {
    assert.equal(
      await rerankCloudOrNoop({ ...baseOpts, url, fetchImpl: impl }),
      null,
      `${url} must be refused before fetch`,
    );
  }
  assert.equal(calls.length, 0, "refused endpoints must never reach fetch");

  for (const url of [
    "https://rerank.example.invalid/v1/rerank",
    "http://127.0.0.1:8080/v1/rerank",
    "http://localhost:8080/v1/rerank",
    "http://[::1]:8080/v1/rerank",
  ]) {
    const out = await rerankCloudOrNoop({ ...baseOpts, url, fetchImpl: impl });
    assert.ok(out !== null, `${url} must reach fetch`);
  }
  assert.equal(calls.length, 4, "https + loopback http endpoints reached fetch");
});
