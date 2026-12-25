import assert from "node:assert/strict";
import { test } from "node:test";

import { applyRecallRerankProvider, type RecallRerankProviderOptions } from "./rerank-provider.js";
import type { QmdSearchResult } from "./types.js";

const SIGNAL = new AbortController().signal;

function result(namespace: string, path: string, snippet: string, score = 1): QmdSearchResult {
  return { docid: path, namespace, path, snippet, score };
}

function opts(over: Partial<RecallRerankProviderOptions> = {}): RecallRerankProviderOptions {
  return {
    provider: "local",
    query: "q",
    results: [],
    local: { chatCompletion: async () => null },
    timeoutMs: 1000,
    maxCandidates: 10,
    cacheEnabled: false,
    cacheTtlMs: 0,
    ...over,
  };
}

test("an unknown provider returns the results array untouched and never calls a ranker", async () => {
  let calls = 0;
  const results = [result("ns", "a.md", "text")];
  const got = await applyRecallRerankProvider(
    // SAFETY: "hybrid" is deliberately not a valid provider; the gate must fail open.
    opts({
      provider: "hybrid" as RecallRerankProviderOptions["provider"],
      results,
      local: {
        chatCompletion: async () => {
          calls += 1;
          return null;
        },
      },
    })
  );
  assert.equal(got, results); // same reference
  assert.equal(calls, 0);
});

test("the lexical provider reorders in process and writes rank-normalized effective scores", async () => {
  const results = [
    result("ns", "unrelated.md", "nothing to do with the query"),
    result("ns", "on-topic.md", "pnpm lockfile strategy for installs"),
  ];
  const got = await applyRecallRerankProvider(opts({ provider: "lexical", query: "pnpm lockfile", results }));
  assert.equal(got[0].path, "on-topic.md");
  assert.equal(got[0].effectiveScore, 1);
  assert.equal(got[1].effectiveScore, 0.5);
  assert.equal(got[1].score, 1); // raw score stays untouched
});

test("effective scores are (n-i)/n over the whole returned list", async () => {
  const results = [
    result("ns", "z.md", "pnpm lockfile one"),
    result("ns", "y.md", "pnpm lockfile two"),
    result("ns", "x.md", "pnpm lockfile three"),
  ];
  const got = await applyRecallRerankProvider(opts({ provider: "lexical", query: "pnpm lockfile", results }));
  assert.deepEqual(
    got.map((r) => r.effectiveScore),
    [1, 2 / 3, 1 / 3]
  );
});

test("the local provider reorders by the client's numbered order (ids never reach the model)", async () => {
  const results = [result("ns-a", "a.md", "first text"), result("ns-a", "b.md", "second text")];
  // the protocol numbers candidates 1..n and the reply order is those numbers best-first
  let userPrompt = "";
  const local = {
    chatCompletion: async (messages: Array<{ role: string; content: string }>) => {
      userPrompt = messages.find((m) => m.role === "user")?.content ?? "";
      return { content: '{"order": [2, 1]}' };
    },
  };
  const got = await applyRecallRerankProvider(opts({ provider: "local", results, local, signal: SIGNAL }));
  assert.deepEqual(
    got.map((r) => r.path),
    ["b.md", "a.md"]
  );
  assert.equal(got[0].effectiveScore, 1);
  // the prompt carries numbered candidates; the ids stay local
  assert.equal(userPrompt.includes('[1,"first text"]'), true);
  assert.equal(userPrompt.includes('[2,"second text"]'), true);
  assert.equal(userPrompt.includes("a.md"), false);
  assert.equal(userPrompt.includes("b.md"), false);
});

test("the local client gets a system+user prompt and a forwarded abort signal", async () => {
  interface SeenLocalCall {
    messages?: Array<{ role: string }>;
    signal?: AbortSignal;
  }
  let seen: SeenLocalCall = {};
  const results = [result("ns", "a.md", "snip one"), result("ns", "b.md", "snip two")];
  await applyRecallRerankProvider(
    opts({
      provider: "local",
      results,
      signal: SIGNAL,
      local: {
        chatCompletion: async (messages, options) => {
          seen = { messages, signal: options?.signal };
          return null;
        },
      },
    })
  );
  assert.deepEqual(
    (seen.messages ?? []).map((m) => m.role),
    ["system", "user"]
  );
  assert.ok(seen.signal instanceof AbortSignal); // a signal is forwarded (own timer combined), identity is not guaranteed

  // a caller-owned abort must reach the client through the composed signal — the bare
  // instanceof check above also holds for the client's own limit signal, so it proves nothing
  const caller = new AbortController();
  caller.abort();
  seen = {};
  await applyRecallRerankProvider(
    opts({
      provider: "local",
      results,
      signal: caller.signal,
      local: {
        chatCompletion: async (messages, options) => {
          seen = { messages, signal: options?.signal };
          return null;
        },
      },
    })
  );
  assert.equal(seen.signal?.aborted, true); // only true if the caller's signal was composed in
});

test("a local client answering null is fail-open: results untouched, scores unchanged", async () => {
  const results = [result("ns", "a.md", "s", 7), result("ns", "b.md", "s", 3)];
  const got = await applyRecallRerankProvider(
    opts({ provider: "local", results, local: { chatCompletion: async () => null } })
  );
  assert.equal(got, results);
  assert.deepEqual(
    got.map((r) => r.effectiveScore),
    [undefined, undefined]
  );
  assert.deepEqual(
    got.map((r) => r.score),
    [7, 3]
  );
});

test("the cloud provider without a url is a noop", async () => {
  const results = [result("ns", "a.md", "s")];
  const got = await applyRecallRerankProvider(opts({ provider: "cloud", results }));
  assert.equal(got, results);
});

test("the cap applies before ranking: over-cap candidates are never scored or promoted", async () => {
  const results = [result("ns", "a.md", "nothing relevant here"), result("ns", "b.md", "pnpm lockfile winner")];
  const got = await applyRecallRerankProvider(
    opts({ provider: "lexical", query: "pnpm lockfile", results, maxCandidates: 1 })
  );
  // only the capped a.md was scored, so b.md (the real lexical winner) cannot be
  // promoted; a.md keeps pole position by original order, and scores are still
  // rank-normalized over the whole returned list
  assert.deepEqual(
    got.map((r) => r.path),
    ["a.md", "b.md"]
  );
  assert.deepEqual(
    got.map((r) => r.effectiveScore),
    [1, 0.5]
  );
});

test("cross-namespace same-path candidates keep distinct ids and both survive", async () => {
  const results = [result("work", "setup.md", "no match text"), result("home", "setup.md", "pnpm lockfile note")];
  const got = await applyRecallRerankProvider(opts({ provider: "lexical", query: "pnpm lockfile", results }));
  assert.deepEqual(
    got.map((r) => r.namespace),
    ["home", "work"]
  );
});

test("empty snippet falls back to the path as the candidate text", async () => {
  const results = [result("ns", "plain.md", ""), result("ns", "pnpm-lockfile.md", "")];
  const got = await applyRecallRerankProvider(opts({ provider: "lexical", query: "pnpm lockfile", results }));
  assert.equal(got[0].path, "pnpm-lockfile.md");
});
