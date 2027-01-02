import assert from "node:assert/strict";
import test from "node:test";

import { initLogger, resetLogger } from "./logger.js";
import {
  rerankOutputTokenBudget,
  rerankModelReplyIsStructured,
  RERANK_HTTP_SNIPPET_CHARS,
  RERANK_LLM_MAX_CANDIDATES,
  RERANK_LLM_SNIPPET_CHARS,
  RerankCache,
  parseRerankResponse,
  rerankLocalOrNoop,
  tryHttpRerank,
} from "./rerank.js";

test("rerankLocalOrNoop tags rerank requests as recall-critical", async () => {
  const calls: Array<{
    messages: Array<{ role: string; content: string }>;
    options?: {
      maxTokens?: number;
      temperature?: number;
      timeoutMs?: number;
      operation?: string;
      priority?: "recall-critical" | "background";
    };
  }> = [];

  const rankedIds = await rerankLocalOrNoop({
    query: "API rate limit issue",
    candidates: [
      { id: "a", snippet: "API rate limit is 1000 requests per minute." },
      { id: "b", snippet: "Deployment note." },
    ],
    local: {
      async chatCompletion(messages, options) {
        calls.push({ messages, options });
        return {
          content: JSON.stringify({ order: [1, 2] }),
        };
      },
    },
    enabled: true,
    timeoutMs: 1_500,
    maxCandidates: 5,
    cacheEnabled: false,
    cacheTtlMs: 60_000,
  });

  assert.deepEqual(rankedIds, ["a", "b"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.options?.operation, "rerank");
  assert.equal(calls[0]?.options?.priority, "recall-critical");
  assert.equal(calls[0]?.options?.maxTokens, rerankOutputTokenBudget(2));
  assert.equal(calls[0]?.options?.timeoutMs, 1_500);
  const user = JSON.parse(calls[0]?.messages[1]?.content ?? "{}");
  assert.ok(Array.isArray(user.c));
  assert.ok(user.c[0][1].length <= RERANK_LLM_SNIPPET_CHARS);
});

test("rerankLocalOrNoop caps payload at eight snippets and sixty-four chars", async () => {
  const longSnippet = `${"z".repeat(80)} end`;
  const calls: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const candidates = Array.from({ length: 9 }, (_, i) => ({
    id: `id${i}`,
    snippet: i === 0 ? longSnippet : `note ${i}`,
  }));
  await rerankLocalOrNoop({
    query: "q",
    candidates,
    local: {
      async chatCompletion(messages) {
        calls.push({ messages });
        return { content: JSON.stringify({ order: candidates.slice(0, 8).map((_, i) => i + 1) }) };
      },
    },
    enabled: true,
    timeoutMs: 1_500,
    maxCandidates: RERANK_LLM_MAX_CANDIDATES,
    cacheEnabled: false,
    cacheTtlMs: 1,
  });
  const user = JSON.parse(calls[0]?.messages[1]?.content ?? "{}");
  assert.equal(user.c.length, RERANK_LLM_MAX_CANDIDATES);
  assert.deepEqual(
    user.c.map((row: [number, string]) => row[0]),
    candidates.slice(0, RERANK_LLM_MAX_CANDIDATES).map((_, i) => i + 1),
  );
  const normalized = longSnippet.replace(/\s+/g, " ").trim();
  assert.equal(user.c[0][1], normalized.slice(0, RERANK_LLM_SNIPPET_CHARS));
});

test("rerankOutputTokenBudget grows with candidate count", () => {
  assert.equal(rerankOutputTokenBudget(2), 44);
  assert.equal(rerankOutputTokenBudget(8), 104);
  assert.ok(rerankOutputTokenBudget(30) <= 256);
});

test("parseRerankResponse keeps every candidate when order id repeats", () => {
  const candidates = [
    { id: "a", originalIndex: 0 },
    { id: "a", originalIndex: 1 },
    { id: "b", originalIndex: 2 },
  ];
  const ranked = parseRerankResponse(
    JSON.stringify({ order: ["a", "b"] }),
    candidates
  );
  assert.deepEqual(
    ranked.map((x) => x.originalIndex),
    [0, 1, 2]
  );
});

test("rerankLocalOrNoop does not cache fallback order from garbage model output", async () => {
  let calls = 0;
  const cache = new RerankCache();
  const base = {
    query: "q",
    candidates: [
      { id: "a", snippet: "x" },
      { id: "b", snippet: "y" },
    ],
    local: {
      async chatCompletion() {
        calls += 1;
        return { content: "not json at all" };
      },
    },
    enabled: true,
    timeoutMs: 1_500,
    maxCandidates: 5,
    cacheEnabled: true,
    cacheTtlMs: 60_000,
  };
  assert.equal(rerankModelReplyIsStructured("not json at all"), false);
  const first = await rerankLocalOrNoop({ ...base, cache });
  assert.deepEqual(first, ["a", "b"]);
  const second = await rerankLocalOrNoop({ ...base, cache });
  assert.deepEqual(second, ["a", "b"]);
  assert.equal(calls, 2);
});

test("parseRerankResponse accepts compact order array", () => {
  const candidates = [
    { id: "a", originalIndex: 0 },
    { id: "b", originalIndex: 1 },
    { id: "c", originalIndex: 2 },
  ];
  const ranked = parseRerankResponse(
    JSON.stringify({ order: ["b", "a"] }),
    candidates
  );
  assert.deepEqual(
    ranked.map((x) => x.id),
    ["b", "a", "c"]
  );
});

test("parseRerankResponse ranks by scores without order field", () => {
  const candidates = [
    { id: "a", originalIndex: 0 },
    { id: "b", originalIndex: 1 },
  ];
  const ranked = parseRerankResponse(
    JSON.stringify({
      scores: [
        { id: "a", score: 0.2 },
        { id: "b", score: 0.9 },
      ],
    }),
    candidates,
  );
  assert.deepEqual(
    ranked.map((x) => x.id),
    ["b", "a"],
  );
});

test("rerankLocalOrNoop caps timeout at 2500ms for fail-open", async () => {
  const calls: Array<{ options?: { timeoutMs?: number } }> = [];
  await rerankLocalOrNoop({
    query: "q",
    candidates: [
      { id: "a", snippet: "x" },
      { id: "b", snippet: "y" },
    ],
    local: {
      async chatCompletion(_messages, options) {
        calls.push({ options });
        return { content: JSON.stringify({ order: [1, 2] }) };
      },
    },
    enabled: true,
    timeoutMs: 60_000,
    maxCandidates: 5,
    cacheEnabled: false,
    cacheTtlMs: 1,
  });
  assert.equal(calls[0]?.options?.timeoutMs, 2500);
});

test("rerankLocalOrNoop cache is isolated from caller mutations", async () => {
  let calls = 0;
  const cache = new RerankCache();
  const options = {
    query: "API rate limit issue",
    candidates: [
      { id: "a", snippet: "API rate limit is 1000 requests per minute." },
      { id: "b", snippet: "Deployment note." },
    ],
    local: {
      async chatCompletion() {
        calls += 1;
        return {
          content: JSON.stringify({ order: [1, 2] }),
        };
      },
    },
    enabled: true,
    timeoutMs: 1_500,
    maxCandidates: 5,
    cache,
    cacheEnabled: true,
    cacheTtlMs: 60_000,
  };

  const first = await rerankLocalOrNoop(options);
  assert.deepEqual(first, ["a", "b"]);
  first?.reverse();
  first?.push("unknown");

  const second = await rerankLocalOrNoop(options);
  assert.deepEqual(second, ["a", "b"]);
  assert.equal(calls, 1);
});

test("rerankLocalOrNoop cache keys distinguish candidate IDs containing commas", async () => {
  let calls = 0;
  const cache = new RerankCache();
  const commonOptions = {
    query: "API rate limit issue",
    local: {
      async chatCompletion() {
        calls += 1;
        return {
          content:
            calls === 1
              ? JSON.stringify({ order: [2, 1] })
              : JSON.stringify({ order: [2, 1] }),
        };
      },
    },
    enabled: true,
    timeoutMs: 1_500,
    maxCandidates: 5,
    cache,
    cacheEnabled: true,
    cacheTtlMs: 60_000,
  };

  const first = await rerankLocalOrNoop({
    ...commonOptions,
    candidates: [
      { id: "a,b", snippet: "API rate limit is 1000 requests per minute." },
      { id: "c", snippet: "Deployment note." },
    ],
  });
  assert.deepEqual(first, ["c", "a,b"]);

  const second = await rerankLocalOrNoop({
    ...commonOptions,
    candidates: [
      { id: "a", snippet: "API rate limit is 1000 requests per minute." },
      { id: "b,c", snippet: "Deployment note." },
    ],
  });
  assert.deepEqual(second, ["b,c", "a"]);
  assert.equal(calls, 2);
});

test("rerankLocalOrNoop applies the model's order when ids are long paths", async () => {
  // A 1.7B model shortened "|facts/D1-8.md" to "D1-8" when it was sent the ids. Nothing
  // matched, and the ranking was dropped. The model now sees and returns numbers only.
  const candidates = ["one", "two", "three"].map((snippet) => ({ id: `ns|facts/2026-12-23/${snippet}.md`, snippet }));
  for (const order of [[3, 1, 2], ["3", "1", "2"]]) {
    let prompt = "";
    const ranked = await rerankLocalOrNoop({
      query: "which one",
      candidates,
      local: {
        async chatCompletion(messages) {
          prompt = messages.map((m) => m.content).join("\n");
          return { content: JSON.stringify({ order }) };
        },
      },
      enabled: true,
      timeoutMs: 1000,
      maxCandidates: 8,
      cacheEnabled: false,
      cacheTtlMs: 0,
    });
    assert.deepEqual(ranked, [candidates[2]!.id, candidates[0]!.id, candidates[1]!.id]);
    assert.doesNotMatch(prompt, /facts\//);
  }
});

interface FakeHttpRerankCall {
  url: Parameters<typeof fetch>[0];
  init: RequestInit | undefined;
}

interface FakeHttpRerankRequestBody {
  model: string;
  query: string;
  documents: string[];
  top_n: number;
  return_documents: boolean;
}

function makeFakeFetch(
  handler: (input: Parameters<typeof fetch>[0], init: RequestInit | undefined) => Response | Promise<Response>,
) {
  const calls: FakeHttpRerankCall[] = [];
  // SAFETY: test double narrows fetch's overloads to the (input, init) call shape issued by tryHttpRerank.
  const impl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls.push({ url: input, init });
    return handler(input, init);
  }) as typeof fetch;
  return { impl, calls };
}

function makeJsonResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("rerankLocalOrNoop HTTP /v1/rerank fast path succeeds, skips LLM, clamps to 280 chars, and caches", async () => {
  const longSnippet = `${"a".repeat(320)} tail`;
  let llmCalls = 0;
  const cache = new RerankCache();
  const { impl, calls } = makeFakeFetch((_input, init) => {
    // SAFETY: init.body is the JSON string serialized by tryHttpRerank.
    const body = JSON.parse(String(init?.body)) as FakeHttpRerankRequestBody;
    assert.equal(body.model, "custom-npu-rerank");
    assert.equal(body.query, "which snippet matches?");
    assert.equal(body.top_n, 3);
    assert.equal(body.return_documents, false);
    assert.equal(body.documents.length, 3);
    assert.equal(body.documents[0].length, RERANK_HTTP_SNIPPET_CHARS);
    assert.equal(RERANK_HTTP_SNIPPET_CHARS, 280);
    assert.ok(body.documents[0].length > RERANK_LLM_SNIPPET_CHARS);
    assert.equal(body.documents[1], "second candidate");
    assert.equal(body.documents[2], "third candidate");
    return makeJsonResponse(
      JSON.stringify({
        results: [
          { index: 2, relevance_score: 0.92 },
          { index: 0, relevance_score: 0.55 },
          { index: 1, relevance_score: 0.12 },
        ],
      }),
    );
  });

  const opts = {
    query: "which snippet matches?",
    candidates: [
      { id: "ns|a.md", snippet: longSnippet },
      { id: "ns|b.md", snippet: "second candidate" },
      { id: "ns|c.md", snippet: "third candidate" },
    ],
    local: {
      async chatCompletion() {
        llmCalls += 1;
        return { content: JSON.stringify({ order: [1, 2, 3] }) };
      },
    },
    enabled: true,
    timeoutMs: 1_500,
    maxCandidates: 5,
    cache,
    cacheEnabled: true,
    cacheTtlMs: 60_000,
    rerankUrl: "http://127.0.0.1:8080/v1/rerank",
    rerankModel: "custom-npu-rerank",
    fetchImpl: impl,
  };

  const first = await rerankLocalOrNoop(opts);
  assert.deepEqual(first, ["ns|c.md", "ns|a.md", "ns|b.md"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "http://127.0.0.1:8080/v1/rerank");
  assert.equal(calls[0]?.init?.method, "POST");
  assert.equal(llmCalls, 0);

  // Second call hits cache without invoking fetchImpl or local.chatCompletion.
  const second = await rerankLocalOrNoop(opts);
  assert.deepEqual(second, ["ns|c.md", "ns|a.md", "ns|b.md"]);
  assert.equal(calls.length, 1);
  assert.equal(llmCalls, 0);
});

test("rerankLocalOrNoop activates HTTP fast path via REMNIC_RERANK_URL and REMNIC_RERANK_MODEL env vars", async (t) => {
  const prevUrl = process.env.REMNIC_RERANK_URL;
  const prevModel = process.env.REMNIC_RERANK_MODEL;
  t.after(() => {
    if (prevUrl === undefined) delete process.env.REMNIC_RERANK_URL;
    else process.env.REMNIC_RERANK_URL = prevUrl;
    if (prevModel === undefined) delete process.env.REMNIC_RERANK_MODEL;
    else process.env.REMNIC_RERANK_MODEL = prevModel;
  });

  // With env vars set, HTTP fast path runs with configured URL and model.
  process.env.REMNIC_RERANK_URL = "  http://127.0.0.1:8081/v1/rerank  ";
  process.env.REMNIC_RERANK_MODEL = "  npu-tiny-reranker  ";
  let llmCalls = 0;
  const seenModels: string[] = [];
  const { impl, calls } = makeFakeFetch((_input, init) => {
    // SAFETY: init.body is the JSON string serialized by tryHttpRerank.
    const body = JSON.parse(String(init?.body)) as FakeHttpRerankRequestBody;
    seenModels.push(body.model);
    return makeJsonResponse(
      JSON.stringify({
        results: [
          { index: 1, relevance_score: 0.8 },
          { index: 0, relevance_score: 0.2 },
        ],
      }),
    );
  });

  const envRanked = await rerankLocalOrNoop({
    query: "env query",
    candidates: [
      { id: "a", snippet: "first" },
      { id: "b", snippet: "second" },
    ],
    local: {
      async chatCompletion() {
        llmCalls += 1;
        return { content: JSON.stringify({ order: [1, 2] }) };
      },
    },
    enabled: true,
    timeoutMs: 1_000,
    maxCandidates: 5,
    cacheEnabled: false,
    cacheTtlMs: 0,
    fetchImpl: impl,
  });
  assert.deepEqual(envRanked, ["b", "a"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "http://127.0.0.1:8081/v1/rerank");
  assert.deepEqual(seenModels, ["npu-tiny-reranker"]);
  assert.equal(llmCalls, 0);

  // Without REMNIC_RERANK_MODEL, model defaults to "hailo-rerank".
  delete process.env.REMNIC_RERANK_MODEL;
  await rerankLocalOrNoop({
    query: "default model query",
    candidates: [
      { id: "a", snippet: "first" },
      { id: "b", snippet: "second" },
    ],
    local: {
      async chatCompletion() {
        llmCalls += 1;
        return { content: JSON.stringify({ order: [1, 2] }) };
      },
    },
    enabled: true,
    timeoutMs: 1_000,
    maxCandidates: 5,
    cacheEnabled: false,
    cacheTtlMs: 0,
    fetchImpl: impl,
  });
  assert.deepEqual(seenModels, ["npu-tiny-reranker", "hailo-rerank"]);
  assert.equal(llmCalls, 0);

  // With REMNIC_RERANK_URL unset, exact existing LLM path runs and fetchImpl is untouched.
  delete process.env.REMNIC_RERANK_URL;
  const fallbackRanked = await rerankLocalOrNoop({
    query: "unset env query",
    candidates: [
      { id: "a", snippet: "first" },
      { id: "b", snippet: "second" },
    ],
    local: {
      async chatCompletion() {
        llmCalls += 1;
        return { content: JSON.stringify({ order: [1, 2] }) };
      },
    },
    enabled: true,
    timeoutMs: 1_000,
    maxCandidates: 5,
    cacheEnabled: false,
    cacheTtlMs: 0,
    fetchImpl: impl,
  });
  assert.deepEqual(fallbackRanked, ["a", "b"]);
  assert.equal(calls.length, 2);
  assert.equal(llmCalls, 1);
});

test("rerankLocalOrNoop fails open to local LLM on HTTP transport, status, payload, and URL errors", async () => {
  const candidates = [
    { id: "a", snippet: "alpha" },
    { id: "b", snippet: "beta" },
    { id: "c", snippet: "gamma" },
  ];

  const cases: Array<{
    name: string;
    rerankUrl?: string;
    timeoutMs?: number;
    expectFetchCalled: boolean;
    handler: (input: Parameters<typeof fetch>[0], init: RequestInit | undefined) => Response | Promise<Response>;
  }> = [
    {
      name: "network reject",
      expectFetchCalled: true,
      handler: () => Promise.reject(new Error("ECONNREFUSED")),
    },
    {
      name: "AbortError timeout",
      expectFetchCalled: true,
      handler: () => Promise.reject(new DOMException("The operation was aborted", "AbortError")),
    },
    {
      name: "HTTP 500",
      expectFetchCalled: true,
      handler: () => makeJsonResponse(JSON.stringify({ error: "internal" }), 500),
    },
    {
      name: "malformed JSON",
      expectFetchCalled: true,
      handler: () => makeJsonResponse("{not valid json"),
    },
    {
      name: "null JSON body",
      expectFetchCalled: true,
      handler: () => makeJsonResponse("null"),
    },
    {
      name: "partial coverage",
      expectFetchCalled: true,
      handler: () =>
        makeJsonResponse(
          JSON.stringify({
            results: [
              { index: 0, relevance_score: 0.9 },
              { index: 1, relevance_score: 0.4 },
            ],
          }),
        ),
    },
    {
      name: "NaN/non-numeric score",
      expectFetchCalled: true,
      handler: () =>
        makeJsonResponse(
          JSON.stringify({
            results: [
              { index: 0, relevance_score: 0.9 },
              { index: 1, relevance_score: "NaN" },
              { index: 2, relevance_score: 0.1 },
            ],
          }),
        ),
    },
    {
      name: "NaN numeric score",
      expectFetchCalled: true,
      handler: () => {
        const res = new Response("", { status: 200 });
        Object.defineProperty(res, "json", {
          value: async () => ({
            results: [
              { index: 0, relevance_score: Number.NaN },
              { index: 1, relevance_score: 0.5 },
              { index: 2, relevance_score: 0.1 },
            ],
          }),
        });
        return res;
      },
    },
    {
      name: "Infinity numeric score",
      expectFetchCalled: true,
      handler: () => {
        const res = new Response("", { status: 200 });
        Object.defineProperty(res, "json", {
          value: async () => ({
            results: [
              { index: 0, relevance_score: Number.POSITIVE_INFINITY },
              { index: 1, relevance_score: 0.5 },
              { index: 2, relevance_score: 0.1 },
            ],
          }),
        });
        return res;
      },
    },
    {
      name: "non-integer float index",
      expectFetchCalled: true,
      handler: () =>
        makeJsonResponse(
          JSON.stringify({
            results: [
              { index: 0.5, relevance_score: 0.9 },
              { index: 1, relevance_score: 0.5 },
              { index: 2, relevance_score: 0.1 },
            ],
          }),
        ),
    },
    {
      name: "duplicate index",
      expectFetchCalled: true,
      handler: () =>
        makeJsonResponse(
          JSON.stringify({
            results: [
              { index: 0, relevance_score: 0.9 },
              { index: 0, relevance_score: 0.8 },
              { index: 1, relevance_score: 0.5 },
              { index: 2, relevance_score: 0.1 },
            ],
          }),
        ),
    },
    {
      name: "out-of-range index",
      expectFetchCalled: true,
      handler: () =>
        makeJsonResponse(
          JSON.stringify({
            results: [
              { index: 0, relevance_score: 0.9 },
              { index: 1, relevance_score: 0.5 },
              { index: 99, relevance_score: 0.1 },
            ],
          }),
        ),
    },
    {
      name: "negative index",
      expectFetchCalled: true,
      handler: () =>
        makeJsonResponse(
          JSON.stringify({
            results: [
              { index: -1, relevance_score: 0.9 },
              { index: 1, relevance_score: 0.5 },
              { index: 2, relevance_score: 0.1 },
            ],
          }),
        ),
    },
    {
      name: "invalid URL scheme (ftp://)",
      rerankUrl: "ftp://127.0.0.1:8080/v1/rerank",
      expectFetchCalled: false,
      handler: () => makeJsonResponse(JSON.stringify({ results: [] })),
    },
    {
      name: "malformed URL",
      rerankUrl: "not-a-valid-url",
      expectFetchCalled: false,
      handler: () => makeJsonResponse(JSON.stringify({ results: [] })),
    },
  ];

  for (const tc of cases) {
    let llmCalls = 0;
    const { impl, calls } = makeFakeFetch(tc.handler);
    const ranked = await rerankLocalOrNoop({
      query: `fail-open ${tc.name}`,
      candidates,
      local: {
        async chatCompletion() {
          llmCalls += 1;
          return { content: JSON.stringify({ order: [3, 1, 2] }) };
        },
      },
      enabled: true,
      timeoutMs: tc.timeoutMs ?? 500,
      maxCandidates: 5,
      cacheEnabled: false,
      cacheTtlMs: 0,
      rerankUrl: tc.rerankUrl ?? "http://127.0.0.1:8080/v1/rerank",
      fetchImpl: impl,
    });
    assert.deepEqual(ranked, ["c", "a", "b"], `case "${tc.name}" should fall back to LLM order`);
    assert.equal(llmCalls, 1, `case "${tc.name}" should call local.chatCompletion once`);
    assert.equal(
      calls.length,
      tc.expectFetchCalled ? 1 : 0,
      `case "${tc.name}" fetch call count mismatch`,
    );
  }
});

test("tryHttpRerank breaks relevance_score ties by original index ascending", async () => {
  const { impl } = makeFakeFetch(() =>
    makeJsonResponse(
      JSON.stringify({
        results: [
          { index: 3, relevance_score: 0.75 },
          { index: 2, relevance_score: 0.25 },
          { index: 1, relevance_score: 0.75 },
          { index: 0, relevance_score: 0.25 },
        ],
      }),
    ),
  );

  const ranked = await tryHttpRerank({
    url: "https://rerank.example.invalid/v1/rerank",
    query: "tie break",
    candidates: [
      { id: "id0", snippet: "zero" },
      { id: "id1", snippet: "one" },
      { id: "id2", snippet: "two" },
      { id: "id3", snippet: "three" },
    ],
    timeoutMs: 500,
    fetchImpl: impl,
  });

  assert.deepEqual(ranked, ["id1", "id3", "id0", "id2"]);
});

test("rerankLocalOrNoop stops without calling local LLM when caller signal aborts during HTTP rerank", async () => {
  const caller = new AbortController();
  let llmCalls = 0;
  const { impl, calls } = makeFakeFetch((_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
      });
      caller.abort();
    }),
  );

  const ranked = await rerankLocalOrNoop({
    query: "aborted recall",
    candidates: [
      { id: "a", snippet: "alpha" },
      { id: "b", snippet: "beta" },
    ],
    local: {
      async chatCompletion() {
        llmCalls += 1;
        return { content: JSON.stringify({ order: [1, 2] }) };
      },
    },
    enabled: true,
    timeoutMs: 1_000,
    maxCandidates: 5,
    cacheEnabled: false,
    cacheTtlMs: 0,
    signal: caller.signal,
    rerankUrl: "http://127.0.0.1:8080/v1/rerank",
    fetchImpl: impl,
  });

  assert.equal(ranked, null);
  assert.equal(calls.length, 1);
  assert.equal(llmCalls, 0);
});

test("rerankLocalOrNoop enforces one shared timeout deadline across HTTP and LLM fallback", async () => {
  // Part A: HTTP consumes the entire 60ms timeout budget -> local.chatCompletion is never invoked.
  let llmCallsWhenExhausted = 0;
  const { impl: hangingFetch, calls: hangingCalls } = makeFakeFetch((_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"));
      });
    }),
  );

  const startedAt = Date.now();
  const exhaustedResult = await rerankLocalOrNoop({
    query: "shared budget exhausted",
    candidates: [
      { id: "a", snippet: "alpha" },
      { id: "b", snippet: "beta" },
    ],
    local: {
      async chatCompletion() {
        llmCallsWhenExhausted += 1;
        return { content: JSON.stringify({ order: [2, 1] }) };
      },
    },
    enabled: true,
    timeoutMs: 60,
    maxCandidates: 5,
    cacheEnabled: false,
    cacheTtlMs: 0,
    rerankUrl: "http://127.0.0.1:8080/v1/rerank",
    fetchImpl: hangingFetch,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(exhaustedResult, null);
  assert.equal(hangingCalls.length, 1);
  assert.equal(llmCallsWhenExhausted, 0);
  assert.ok(elapsedMs < 250, `expected bounded elapsed time under 60ms budget, got ${elapsedMs}ms`);

  // Part B: HTTP consumes part of a 250ms budget before failing -> LLM receives only the remaining budget.
  const llmTimeouts: number[] = [];
  const { impl: slowFailFetch } = makeFakeFetch(
    () =>
      new Promise<Response>((resolve) => {
        setTimeout(() => resolve(makeJsonResponse(JSON.stringify({ error: "busy" }), 503)), 50);
      }),
  );

  const fallbackResult = await rerankLocalOrNoop({
    query: "shared budget remainder",
    candidates: [
      { id: "a", snippet: "alpha" },
      { id: "b", snippet: "beta" },
    ],
    local: {
      async chatCompletion(_messages, options) {
        if (options?.timeoutMs !== undefined) llmTimeouts.push(options.timeoutMs);
        return { content: JSON.stringify({ order: [2, 1] }) };
      },
    },
    enabled: true,
    timeoutMs: 250,
    maxCandidates: 5,
    cacheEnabled: false,
    cacheTtlMs: 0,
    rerankUrl: "http://127.0.0.1:8080/v1/rerank",
    fetchImpl: slowFailFetch,
  });

  assert.deepEqual(fallbackResult, ["b", "a"]);
  assert.equal(llmTimeouts.length, 1);
  assert.ok(
    llmTimeouts[0] > 0 && llmTimeouts[0] <= 215,
    `expected LLM fallback timeout strictly reduced by HTTP duration, got ${llmTimeouts[0]}ms`,
  );
});

test("tryHttpRerank sanitizes debug error logs and never leaks URLs or credentials", async (t) => {
  const debugLines: string[] = [];
  initLogger(
    {
      info() {},
      warn() {},
      error() {},
      debug(msg) {
        debugLines.push(msg);
      },
    },
    true,
  );
  t.after(() => {
    resetLogger();
  });

  const secretUrl = "https://user:secretpass@127.0.0.1:9999/v1/rerank";
  const { impl } = makeFakeFetch(() =>
    Promise.reject(
      new TypeError(`fetch failed for ${secretUrl}`, {
        cause: new Error(`ECONNREFUSED ${secretUrl}`),
      }),
    ),
  );

  const result = await tryHttpRerank({
    url: secretUrl,
    query: "sanitize error logs",
    candidates: [
      { id: "a", snippet: "alpha" },
      { id: "b", snippet: "beta" },
    ],
    timeoutMs: 200,
    fetchImpl: impl,
  });

  assert.equal(result, null);
  assert.ok(debugLines.length > 0, "expected at least one debug log entry");
  assert.ok(
    debugLines.some((line) => line.includes("TypeError")),
    "expected error class name in debug log",
  );
  for (const line of debugLines) {
    assert.ok(!line.includes("secretpass"), `credential leaked in debug log: ${line}`);
    assert.ok(!line.includes("user:"), `username leaked in debug log: ${line}`);
    assert.ok(!line.includes("127.0.0.1:9999"), `raw URL host leaked in debug log: ${line}`);
  }
});

test("rerankLocalOrNoop partitions RerankCache by effective reranker (HTTP vs LLM and model)", async () => {
  const cache = new RerankCache();
  let llmCalls = 0;
  const { impl, calls } = makeFakeFetch((_input, init) => {
    // SAFETY: init.body is the JSON string serialized by tryHttpRerank.
    const body = JSON.parse(String(init?.body)) as FakeHttpRerankRequestBody;
    return makeJsonResponse(
      JSON.stringify({
        results:
          body.model === "model-a"
            ? [
                { index: 1, relevance_score: 0.9 },
                { index: 0, relevance_score: 0.1 },
              ]
            : [
                { index: 0, relevance_score: 0.95 },
                { index: 1, relevance_score: 0.05 },
              ],
      }),
    );
  });

  const shared = {
    query: "partitioned cache query",
    candidates: [
      { id: "a", snippet: "alpha" },
      { id: "b", snippet: "beta" },
    ],
    local: {
      async chatCompletion() {
        llmCalls += 1;
        return { content: JSON.stringify({ order: [1, 2] }) };
      },
    },
    enabled: true,
    timeoutMs: 500,
    maxCandidates: 5,
    cache,
    cacheEnabled: true,
    cacheTtlMs: 60_000,
  };

  // 1. Populate cache via HTTP rerank (model-a).
  const httpA = await rerankLocalOrNoop({
    ...shared,
    rerankUrl: "http://127.0.0.1:8080/v1/rerank",
    rerankModel: "model-a",
    fetchImpl: impl,
  });
  assert.deepEqual(httpA, ["b", "a"]);
  assert.equal(calls.length, 1);
  assert.equal(llmCalls, 0);

  // 2. Subsequent call with rerankUrl unset MUST NOT receive the cached HTTP result.
  const llmRes = await rerankLocalOrNoop({
    ...shared,
    fetchImpl: impl,
  });
  assert.deepEqual(llmRes, ["a", "b"]);
  assert.equal(llmCalls, 1);
  assert.equal(calls.length, 1);

  // 3. Different HTTP model gets its own cache partition.
  const httpB = await rerankLocalOrNoop({
    ...shared,
    rerankUrl: "http://127.0.0.1:8080/v1/rerank",
    rerankModel: "model-b",
    fetchImpl: impl,
  });
  assert.deepEqual(httpB, ["a", "b"]);
  assert.equal(calls.length, 2);
  assert.equal(llmCalls, 1);
});

test("rerankLocalOrNoop ignores legacy ENGRAM_RERANK_URL when REMNIC_RERANK_URL is unset", async (t) => {
  const prevRemnicUrl = process.env.REMNIC_RERANK_URL;
  const prevRemnicModel = process.env.REMNIC_RERANK_MODEL;
  const prevEngramUrl = process.env.ENGRAM_RERANK_URL;
  const prevEngramModel = process.env.ENGRAM_RERANK_MODEL;
  t.after(() => {
    if (prevRemnicUrl === undefined) delete process.env.REMNIC_RERANK_URL;
    else process.env.REMNIC_RERANK_URL = prevRemnicUrl;
    if (prevRemnicModel === undefined) delete process.env.REMNIC_RERANK_MODEL;
    else process.env.REMNIC_RERANK_MODEL = prevRemnicModel;
    if (prevEngramUrl === undefined) delete process.env.ENGRAM_RERANK_URL;
    else process.env.ENGRAM_RERANK_URL = prevEngramUrl;
    if (prevEngramModel === undefined) delete process.env.ENGRAM_RERANK_MODEL;
    else process.env.ENGRAM_RERANK_MODEL = prevEngramModel;
  });

  delete process.env.REMNIC_RERANK_URL;
  delete process.env.REMNIC_RERANK_MODEL;
  process.env.ENGRAM_RERANK_URL = "http://127.0.0.1:8080/v1/rerank";
  process.env.ENGRAM_RERANK_MODEL = "legacy-model";

  let llmCalls = 0;
  const { impl, calls } = makeFakeFetch(() =>
    makeJsonResponse(
      JSON.stringify({
        results: [
          { index: 1, relevance_score: 0.9 },
          { index: 0, relevance_score: 0.1 },
        ],
      }),
    ),
  );

  const ranked = await rerankLocalOrNoop({
    query: "ignore legacy env",
    candidates: [
      { id: "a", snippet: "alpha" },
      { id: "b", snippet: "beta" },
    ],
    local: {
      async chatCompletion() {
        llmCalls += 1;
        return { content: JSON.stringify({ order: [1, 2] }) };
      },
    },
    enabled: true,
    timeoutMs: 500,
    maxCandidates: 5,
    cacheEnabled: false,
    cacheTtlMs: 0,
    fetchImpl: impl,
  });

  assert.deepEqual(ranked, ["a", "b"]);
  assert.equal(calls.length, 0);
  assert.equal(llmCalls, 1);
});

test("rerankLocalOrNoop enforces hard deadline even when HTTP or LLM provider ignores abort signal", async () => {
  const cache = new RerankCache();

  // Case 1: Uncooperative HTTP fetch ignores AbortSignal and resolves at 150ms despite 45ms budget.
  let llmCalls = 0;
  const { impl: uncooperativeFetch } = makeFakeFetch(
    () =>
      new Promise<Response>((resolve) => {
        setTimeout(
          () =>
            resolve(
              makeJsonResponse(
                JSON.stringify({
                  results: [
                    { index: 1, relevance_score: 0.99 },
                    { index: 0, relevance_score: 0.1 },
                  ],
                }),
              ),
            ),
          150,
        );
      }),
  );

  const t0 = Date.now();
  const httpOut = await rerankLocalOrNoop({
    query: "uncooperative http",
    candidates: [
      { id: "a", snippet: "alpha" },
      { id: "b", snippet: "beta" },
    ],
    local: {
      async chatCompletion() {
        llmCalls += 1;
        return { content: JSON.stringify({ order: [2, 1] }) };
      },
    },
    enabled: true,
    timeoutMs: 45,
    maxCandidates: 5,
    cache,
    cacheEnabled: true,
    cacheTtlMs: 60_000,
    rerankUrl: "http://127.0.0.1:8895/v1/rerank",
    fetchImpl: uncooperativeFetch,
  });
  const httpElapsed = Date.now() - t0;

  assert.equal(httpOut, null);
  assert.equal(llmCalls, 0);
  assert.ok(httpElapsed < 120, `expected hard deadline near 45ms, got ${httpElapsed}ms`);

  // Wait past the late 150ms resolution and verify late result was NEVER cached.
  await new Promise((r) => setTimeout(r, 140));
  const afterHttp = await rerankLocalOrNoop({
    query: "uncooperative http",
    candidates: [
      { id: "a", snippet: "alpha" },
      { id: "b", snippet: "beta" },
    ],
    local: {
      async chatCompletion() {
        return { content: JSON.stringify({ order: [1, 2] }) };
      },
    },
    enabled: true,
    timeoutMs: 500,
    maxCandidates: 5,
    cache,
    cacheEnabled: true,
    cacheTtlMs: 60_000,
    rerankUrl: "http://127.0.0.1:8895/v1/rerank",
    fetchImpl: makeFakeFetch(() => Promise.reject(new Error("down"))).impl,
  });
  assert.deepEqual(afterHttp, ["a", "b"]);

  // Case 2: Uncooperative local LLM ignores AbortSignal and resolves at 150ms despite 45ms budget.
  const llmCache = new RerankCache();
  const t1 = Date.now();
  const llmOut = await rerankLocalOrNoop({
    query: "uncooperative llm",
    candidates: [
      { id: "a", snippet: "alpha" },
      { id: "b", snippet: "beta" },
    ],
    local: {
      async chatCompletion() {
        await new Promise((r) => setTimeout(r, 150));
        return { content: JSON.stringify({ order: [2, 1] }) };
      },
    },
    enabled: true,
    timeoutMs: 45,
    maxCandidates: 5,
    cache: llmCache,
    cacheEnabled: true,
    cacheTtlMs: 60_000,
  });
  const llmElapsed = Date.now() - t1;

  assert.equal(llmOut, null);
  assert.ok(llmElapsed < 120, `expected hard LLM deadline near 45ms, got ${llmElapsed}ms`);

  // Wait past the late 150ms LLM resolution and verify late result was NEVER cached.
  await new Promise((r) => setTimeout(r, 140));
  let probeCalls = 0;
  const afterLlm = await rerankLocalOrNoop({
    query: "uncooperative llm",
    candidates: [
      { id: "a", snippet: "alpha" },
      { id: "b", snippet: "beta" },
    ],
    local: {
      async chatCompletion() {
        probeCalls += 1;
        return { content: JSON.stringify({ order: [1, 2] }) };
      },
    },
    enabled: true,
    timeoutMs: 500,
    maxCandidates: 5,
    cache: llmCache,
    cacheEnabled: true,
    cacheTtlMs: 60_000,
  });
  assert.deepEqual(afterLlm, ["a", "b"]);
  assert.equal(probeCalls, 1);

  // Case 3: Synchronous setup delay before promise return still honors the exact deadline.
  const syncDelayStart = Date.now();
  const syncOut = await rerankLocalOrNoop({
    query: "sync setup delay",
    candidates: [
      { id: "a", snippet: "alpha" },
      { id: "b", snippet: "beta" },
    ],
    local: {
      chatCompletion() {
        const until = Date.now() + 30;
        while (Date.now() < until) {
          // intentional synchronous setup delay
        }
        return new Promise((resolve) =>
          setTimeout(() => resolve({ content: JSON.stringify({ order: [2, 1] }) }), 200),
        );
      },
    },
    enabled: true,
    timeoutMs: 45,
    maxCandidates: 5,
    cache: new RerankCache(),
    cacheEnabled: true,
    cacheTtlMs: 60_000,
  });
  const syncElapsed = Date.now() - syncDelayStart;
  assert.equal(syncOut, null);
  assert.ok(syncElapsed < 75, `expected sync setup + timer <= 45ms budget, got ${syncElapsed}ms`);
});
