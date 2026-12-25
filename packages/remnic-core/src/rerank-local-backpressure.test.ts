import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { parseConfig } from "./config.js";
import { getLocalLlmConcurrencyLimiter, resetLocalLlmRateLimitStateForTests } from "./local-llm-rate-limit.js";
import { LocalLlmClient } from "./local-llm.js";
import { applyRecallRerankProvider, type RecallRerankLocalClient } from "./rerank-provider.js";
import type { QmdSearchResult } from "./types.js";

/**
 * A client runs one recall-critical request at a time, so every local rerank
 * waits for the one before it. These tests pin that a rerank nobody waits for
 * any more leaves that line, and that waiting in it counts against the
 * rerank's own time limit. The model is a stubbed `fetch`.
 */

/** Longer than a step here takes on a busy host, and below the 2.5 s cap on one local rerank request. */
const STILL_WAITING_MS = 1_500;

function createClient(port: number): LocalLlmClient {
  return new LocalLlmClient(parseConfig({
    memoryDir: "/tmp/remnic-rerank-backpressure-test",
    localLlmEnabled: true,
    localLlmModel: "test-local-model",
    localLlmUrl: `http://127.0.0.1:${port}`,
    localLlmRetry5xxCount: 1,
    localLlmRetryBackoffMs: 1,
  }));
}

const results: QmdSearchResult[] = ["first", "second"].map((name) => ({
  docid: name,
  path: `facts/${name}.md`,
  score: 1,
  snippet: name,
}));

const paths = (ranked: QmdSearchResult[]): string[] => ranked.map((result) => result.path);
const KEPT_ORDER = ["facts/first.md", "facts/second.md"];
const MODEL_ORDER = ["facts/second.md", "facts/first.md"];

function rerank(
  local: RecallRerankLocalClient,
  query: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<QmdSearchResult[]> {
  return applyRecallRerankProvider({
    provider: "local",
    query,
    results,
    local,
    timeoutMs: options.timeoutMs ?? 8_000,
    maxCandidates: 8,
    cacheEnabled: false,
    cacheTtlMs: 0,
    signal: options.signal,
  });
}

/** A model server that never answers a prompt containing `stuck` and answers every other one at once. */
async function withModel(run: (sent: string[]) => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/chat/completions")) {
      return Response.json({ object: "list", data: [{ id: "test-local-model", object: "model" }] });
    }
    const { messages } = JSON.parse(String(init?.body));
    const query: string = JSON.parse(messages[1].content).q;
    sent.push(query);
    if (query.includes("stuck")) {
      const aborted = Promise.withResolvers<never>();
      init?.signal?.addEventListener("abort", () => aborted.reject(init.signal?.reason), { once: true });
      await aborted.promise;
    }
    return Response.json({ choices: [{ message: { content: '{"order":[2,1]}' } }] });
  };
  resetLocalLlmRateLimitStateForTests();
  try {
    await run(sent);
  } finally {
    globalThis.fetch = original;
    resetLocalLlmRateLimitStateForTests();
  }
}

async function eventually(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) assert.fail(`never happened: ${what}`);
    await sleep(1);
  }
}

async function promptly(work: Promise<QmdSearchResult[]>, complaint: string): Promise<string[]> {
  const ranked = await Promise.race([work, sleep(STILL_WAITING_MS, null)]);
  return paths(ranked ?? assert.fail(complaint));
}

test("a rerank whose recall has moved on frees the line for the next recall", async () => {
  await withModel(async (sent) => {
    const client = createClient(4301);
    const recallDeadline = new AbortController();
    const abandoned = rerank(client, "stuck", { signal: recallDeadline.signal });
    await eventually(() => sent.length === 1, "the first rerank reaches the model");
    const next = rerank(client, "next");

    recallDeadline.abort();

    assert.deepEqual(await promptly(next, "the next rerank waits behind one that nobody reads"), MODEL_ORDER);
    assert.deepEqual(paths(await abandoned), KEPT_ORDER);
    assert.deepEqual(sent, ["stuck", "next"], "the abandoned rerank is not sent again");
    assert.equal(getLocalLlmConcurrencyLimiter(4).inFlight, 0);
  });
});

test("a rerank abandoned while it waits is never sent to the model", async () => {
  await withModel(async (sent) => {
    const client = createClient(4302);
    const running = new AbortController();
    const waiting = new AbortController();
    const first = rerank(client, "stuck", { signal: running.signal });
    await eventually(() => sent.length === 1, "the first rerank reaches the model");
    const second = rerank(client, "abandoned in line", { signal: waiting.signal });

    waiting.abort();

    assert.deepEqual(await promptly(second, "an abandoned rerank holds its recall until its turn comes"), KEPT_ORDER);
    running.abort();
    await first;
    assert.deepEqual(paths(await rerank(client, "after")), MODEL_ORDER);
    assert.deepEqual(sent, ["stuck", "after"]);
  });
});

test("the time limit covers the wait in line, and a rerank over it keeps the order it was given", async () => {
  await withModel(async (sent) => {
    const client = createClient(4303);
    const running = new AbortController();
    const first = rerank(client, "stuck", { signal: running.signal });
    await eventually(() => sent.length === 1, "the first rerank reaches the model");

    // No caller signal: the limit has to work on its own.
    const late = rerank(client, "too late", { timeoutMs: 20 });

    assert.deepEqual(await promptly(late, "a 20 ms limit does not count the wait in line"), KEPT_ORDER);
    running.abort();
    await first;
    assert.deepEqual(sent, ["stuck"]);
  });
});

test("the limit is for the whole rerank: a request that ran into it is not sent again", async () => {
  await withModel(async (sent) => {
    const kept = await rerank(createClient(4304), "stuck", { timeoutMs: 50 });
    assert.deepEqual(paths(kept), KEPT_ORDER);
    assert.deepEqual(sent, ["stuck"]);
  });
});

test("a client that throws when it is cancelled leaves the order as it was; any other error is passed on", async () => {
  // The gateway chain behind the same interface rejects on a caller abort, where the local client returns null.
  const abort = new AbortController();
  const cancelled = rerank({
    chatCompletion: (_messages, options) => {
      const rejected = Promise.withResolvers<never>();
      options?.signal?.addEventListener("abort", () => rejected.reject(options.signal?.reason), { once: true });
      return rejected.promise;
    },
  }, "gateway", { signal: abort.signal });
  abort.abort();
  assert.deepEqual(paths(await cancelled), KEPT_ORDER);

  await assert.rejects(
    rerank({ chatCompletion: async () => { throw new Error("broken client"); } }, "gateway"),
    /broken client/,
  );
});
