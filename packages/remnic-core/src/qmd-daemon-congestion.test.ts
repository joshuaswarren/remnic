import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { daemonCongestionForTest, QmdClient, qmdIndexMutationForTest } from "./qmd.js";
import type { QmdDaemonSession } from "./qmd-daemon-session.js";

/**
 * Regression coverage for the recall stall fixed in #3476: when the shared
 * qmd mcp daemon's embedding backend is contended (e.g., another process
 * saturates the GPU), every hybrid lex+vec+hyde query waits behind it. The
 * client must degrade to a lex-only plan for a bounded window instead of
 * paying full-latency hybrid calls on every recall stage.
 */

interface QmdMcpQueryArgs {
  searches?: Array<{ type: string; query: string }>;
  collections?: string[];
  collection?: string;
  query?: string;
  limit?: number;
  rerank?: boolean;
}

interface McpResultDoc {
  docid?: string;
  file?: string;
  path?: string;
  snippet?: string;
  score?: number;
}

interface McpToolResult {
  structuredContent?: { results?: McpResultDoc[] };
}

type CallToolFn = (
  name: string,
  args: QmdMcpQueryArgs,
  timeoutMs: number,
  signal?: AbortSignal
) => Promise<McpToolResult>;

type CongestionInternals = {
  available: boolean;
  daemonAvailable: boolean;
  daemonSlowQueryMs: number;
  daemonCongestionWindowMs: number;
  daemonSession: QmdDaemonSession;
  qmdCapabilities: Record<string, boolean>;
  daemonSlowHybridHedge: boolean;
};

interface CapturedCall {
  name: string;
  args: QmdMcpQueryArgs;
}

function mcpOk(docs: Array<{ path: string }>): McpToolResult {
  return {
    structuredContent: {
      results: docs.map((d) => ({ docid: `id-${d.path}`, file: d.path, snippet: "s", score: 1 })),
    },
  };
}

function makeClient(callTool: CallToolFn) {
  const client = new QmdClient("memories", 3, { daemonUrl: "stdio://qmd" });
  // SAFETY: the stub drives private QmdClient fields by name; every member it
  // sets is exercised by the assertions below.
  const internals: CongestionInternals = client as never;
  internals.available = true;
  internals.daemonAvailable = true;
  internals.daemonSlowQueryMs = 50;
  internals.daemonCongestionWindowMs = 10_000;
  internals.qmdCapabilities = {
    v2McpQueryTool: true,
    structuredSearches: true,
    queryRerankToggle: true,
    intentHints: false,
    explainTraces: false,
    candidateLimit: false,
    chunkStrategy: false,
    mcpIndexSelection: false,
  };
  // SAFETY: the fake session stands in for a real QmdDaemonSession; tests
  // only exercise callTool and use the object as a congestion-map key.
  internals.daemonSession = { isActive: () => true, callTool } as never;
  return { client, internals };
}

function legTypes(call: CapturedCall): string[] {
  return call.args.searches?.map((s) => s.type) ?? [];
}

test("slow hybrid daemon query degrades subsequent queries to lex-only for the window", async () => {
  const calls: CapturedCall[] = [];
  const { client } = makeClient(async (name, args) => {
    calls.push({ name, args });
    // First (hybrid) call is slow — marks congestion. Degraded calls are fast.
    if (calls.length === 1) await sleep(80);
    return mcpOk([{ path: `r${calls.length}.md` }]);
  });

  const first = await client.search("alpha", "memories", 3);
  assert.deepEqual(legTypes(calls[0]!), ["lex", "vec", "hyde"]);
  assert.equal(first.length, 1);

  // Different query text avoids the 60s result cache — the second call must
  // reach the daemon but with the degraded lex-only plan.
  const second = await client.search("beta query", "memories", 3);
  assert.equal(second.length, 1);
  assert.deepEqual(legTypes(calls[1]!), ["lex"]);
});

test("daemon query timeout marks congestion without waiting for a slow success", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient(async (name, args) => {
    calls.push({ name, args });
    if (calls.length === 1) throw new Error("QMD mcp tools/call timed out after 60000ms");
    return mcpOk([{ path: "r.md" }]);
  });

  await client.search("gamma", "memories", 3);
  assert.ok(
    daemonCongestionForTest.get(internals.daemonSession) > performance.now() - 1,
    "timeout should open the congestion window"
  );

  await client.search("delta query", "memories", 3);
  assert.deepEqual(legTypes(calls[1]!), ["lex"]);
  assert.equal(calls[1]!.args.rerank, false); // lex plan never pays the rerank leg
});

test("congestion window expiry restores the hybrid plan", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient(async (name, args) => {
    calls.push({ name, args });
    return mcpOk([{ path: "r.md" }]);
  });
  daemonCongestionForTest.set(internals.daemonSession, performance.now() - 1); // window already elapsed

  await client.search("epsilon", "memories", 3);
  assert.deepEqual(legTypes(calls[0]!), ["lex", "vec", "hyde"]);
});

test("a congested global search stays global — no collection filter in the degraded call", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient(async (name, args) => {
    calls.push({ name, args });
    return mcpOk([{ path: "r.md" }]);
  });
  daemonCongestionForTest.set(internals.daemonSession, performance.now() + 60_000);

  await client.searchGlobal("wide query", 3);
  assert.deepEqual(legTypes(calls[0]!), ["lex"]);
  assert.equal(calls[0]!.args.collections, undefined);
});

test("degraded results cache under the degraded namespace only", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient(async (name, args) => {
    calls.push({ name, args });
    return mcpOk([{ path: `r${calls.length}.md` }]);
  });
  daemonCongestionForTest.set(internals.daemonSession, performance.now() + 60_000);

  await client.search("shared key", "memories", 3);
  assert.deepEqual(legTypes(calls[0]!), ["lex"]);

  // Same query still congested → degraded-cache hit, no new daemon call.
  await client.search("shared key", "memories", 3);
  assert.equal(calls.length, 1);

  // After expiry the same query must run the hybrid plan — the degraded
  // result must not have been written into the std namespace.
  daemonCongestionForTest.set(internals.daemonSession, performance.now() - 1);
  await client.search("shared key", "memories", 3);
  assert.equal(calls.length, 2);
  assert.deepEqual(legTypes(calls[1]!), ["lex", "vec", "hyde"]);
});

test("a congestion mark from one client gates siblings sharing the daemon session", async () => {
  const calls: CapturedCall[] = [];
  const sessionCallTool: CallToolFn = async (name, args) => {
    calls.push({ name, args });
    if (calls.length === 1) await sleep(80); // slow query → marks congestion
    return mcpOk([{ path: `r${calls.length}.md` }]);
  };
  const a = makeClient(sessionCallTool);
  const b = makeClient(sessionCallTool);
  // Registry semantics: both clients retain the same shared session object.
  b.internals.daemonSession = a.internals.daemonSession;

  await a.client.search("slow seed", "memories", 3);
  await b.client.search("sibling query", "memories", 3);
  assert.equal(calls[1]!.args.searches?.[0]?.query, "sibling query");
  assert.deepEqual(legTypes(calls[1]!), ["lex"]);
});

test("an already slow in-flight hybrid query degrades a sibling on the same daemon (#3499)", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const calls: CapturedCall[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sessionCallTool: CallToolFn = async (name, args) => {
    calls.push({ name, args });
    if (calls.length === 1) {
      started.resolve();
      await release.promise;
    }
    return mcpOk([{ path: "result.md" }]);
  };
  const first = makeClient(sessionCallTool);
  const sibling = makeClient(sessionCallTool);
  sibling.internals.daemonSession = first.internals.daemonSession;

  const pending = first.client.search("first recall", "memories", 3);
  try {
    await started.promise;
    assert.deepEqual(legTypes(calls[0]!), ["lex", "vec", "hyde"]);
    now += first.internals.daemonSlowQueryMs;
    const results = await sibling.client.search("second recall", "memories", 3);
    assert.equal(results.length, 1);
    assert.deepEqual(calls[1]!.args.collections, ["memories"]);
    assert.deepEqual(legTypes(calls[1]!), ["lex"]);
    assert.equal(calls[1]!.args.rerank, false);
  } finally {
    release.resolve();
    await pending;
  }
});

test("a repeat of a slow query takes a lexical plan without waiting for the original", async (t) => {
  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  const calls: CapturedCall[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { client, internals } = makeClient(async (name, args) => {
    calls.push({ name, args });
    if (calls.length === 1) {
      started.resolve();
      await release.promise;
      return mcpOk([{ path: "hybrid.md" }]);
    }
    return mcpOk([{ path: "lexical.md" }]);
  });

  const original = client.search("repeat during a slow query", "memories", 3);
  await started.promise;
  now += internals.daemonSlowQueryMs;
  const repeat = client.search("repeat during a slow query", "memories", 3);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 2, "the repeat must not join the slow hybrid call");
    assert.deepEqual(legTypes(calls[1]!), ["lex"]);
    assert.equal((await repeat)[0]?.path, "lexical.md");
  } finally {
    release.resolve();
    await Promise.all([original, repeat]);
  }
  now += internals.daemonCongestionWindowMs + 1;
  assert.equal((await client.search("repeat during a slow query", "memories", 3))[0]?.path, "hybrid.md");
  assert.equal(calls.length, 2);
});

for (const [leg, rerank, gatesSibling] of [
  ["lex", false, false],
  ["lex", undefined, true],
  ["vec", false, true],
] as const) {
  test(`slow in-flight ${leg} (rerank=${rerank ?? "default"}) gates hybrid: ${gatesSibling}`, async (t) => {
    let now = 1000;
    t.mock.method(performance, "now", () => now);
    const calls: CapturedCall[] = [];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { client, internals } = makeClient(async (name, args) => {
      calls.push({ name, args });
      if (calls.length === 1) {
        started.resolve();
        await release.promise;
      }
      return mcpOk([{ path: "result.md" }]);
    });

    const query = `slow ${leg} recall (rerank=${rerank ?? "default"})`;
    const options: Parameters<typeof client.search>[3] = {
      structuredSearches: [{ type: leg, query }],
    };
    if (rerank === false) {
      options.rerank = false;
    }
    const pending = client.search(query, "memories", 3, options);
    try {
      await started.promise;
      assert.deepEqual(legTypes(calls[0]!), [leg]);
      assert.equal(calls[0]!.args.rerank, rerank);
      now += internals.daemonSlowQueryMs;
      const results = await client.search(`hybrid sibling of ${query}`, "memories", 3);
      assert.equal(results[0]?.path, "result.md");
      assert.deepEqual(legTypes(calls[1]!), gatesSibling ? ["lex"] : ["lex", "vec", "hyde"]);
    } finally {
      release.resolve();
      await pending;
    }
  });
}

test("a fresh in-flight call does not gate siblings yet (#3499)", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const calls: CapturedCall[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sessionCallTool: CallToolFn = async (name, args) => {
    calls.push({ name, args });
    if (calls.length === 1) {
      started.resolve();
      await release.promise;
    }
    return mcpOk([{ path: "r.md" }]);
  };
  const first = makeClient(sessionCallTool);
  const sibling = makeClient(sessionCallTool);
  sibling.internals.daemonSession = first.internals.daemonSession;

  const pending = first.client.search("first young recall", "memories", 3);
  try {
    await started.promise;
    now += first.internals.daemonSlowQueryMs - 1;
    const results = await sibling.client.search("second young recall", "memories", 3);
    assert.deepEqual(legTypes(calls[1]!), ["lex", "vec", "hyde"]);
    assert.equal(results.length, 1);
  } finally {
    release.resolve();
    await pending;
  }
});

test("a slow success clears the marker; hybrid returns only after the window also clears (#3499)", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const calls: CapturedCall[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sessionCallTool: CallToolFn = async (name, args) => {
    calls.push({ name, args });
    if (calls.length === 1) {
      started.resolve();
      await release.promise;
    }
    return mcpOk([{ path: "r.md" }]);
  };
  const first = makeClient(sessionCallTool);
  const sibling = makeClient(sessionCallTool);
  sibling.internals.daemonSession = first.internals.daemonSession;

  const pending = first.client.search("first success recall", "memories", 3);
  await started.promise;
  now += first.internals.daemonSlowQueryMs + 1;
  release.resolve();
  await pending; // a slow success still opens the congestion window (#3476)
  assert.equal(
    daemonCongestionForTest.inflightCalls(first.internals.daemonSession),
    0,
    "the marker is removed on success",
  );
  assert.ok(
    daemonCongestionForTest.get(first.internals.daemonSession) > now,
    "the slow success opened the congestion window",
  );
  now += first.internals.daemonCongestionWindowMs + 1;
  const results = await sibling.client.search("second success recall", "memories", 3);
  assert.deepEqual(legTypes(calls[1]!), ["lex", "vec", "hyde"]);
  assert.equal(results.length, 1);
});

test("a failed slow call clears the marker and opens no window (#3499)", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const calls: CapturedCall[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sessionCallTool: CallToolFn = async (name, args) => {
    calls.push({ name, args });
    if (calls.length === 1) {
      started.resolve();
      await release.promise;
      throw new Error("fetch failed");
    }
    return mcpOk([{ path: "r.md" }]);
  };
  const first = makeClient(sessionCallTool);
  const sibling = makeClient(sessionCallTool);
  sibling.internals.daemonSession = first.internals.daemonSession;

  const pending = first.client.search("first failure recall", "memories", 3);
  await started.promise;
  now += first.internals.daemonSlowQueryMs + 1;
  release.resolve();
  const results = await pending; // transient failure degrades to [] without a window
  assert.deepEqual(results, []);
  assert.equal(
    daemonCongestionForTest.inflightCalls(first.internals.daemonSession),
    0,
    "the marker is removed on failure",
  );
  assert.equal(
    daemonCongestionForTest.get(first.internals.daemonSession),
    0,
    "a transient failure opens no congestion window",
  );
  await sibling.client.search("second failure recall", "memories", 3);
  assert.deepEqual(legTypes(calls[1]!), ["lex", "vec", "hyde"]);
});

test("a cancelled slow call clears the marker; the existing slow-cancel window still applies (#3499)", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const calls: CapturedCall[] = [];
  const started = Promise.withResolvers<void>();
  const sessionCallTool: CallToolFn = async (name, args, _timeout, signal) => {
    calls.push({ name, args });
    if (calls.length === 1) {
      started.resolve();
      return new Promise<McpToolResult>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    return mcpOk([{ path: "r.md" }]);
  };
  const first = makeClient(sessionCallTool);
  const sibling = makeClient(sessionCallTool);
  sibling.internals.daemonSession = first.internals.daemonSession;
  const ac = new AbortController();

  const pending = first.client.search("first cancel recall", "memories", 3, undefined, { signal: ac.signal });
  await started.promise;
  now += first.internals.daemonSlowQueryMs + 1;
  ac.abort();
  await assert.rejects(pending, /aborted/);
  assert.equal(
    daemonCongestionForTest.inflightCalls(first.internals.daemonSession),
    0,
    "the marker is removed on cancellation",
  );
  assert.ok(
    daemonCongestionForTest.get(first.internals.daemonSession) > now,
    "a cancellation after the slow mark keeps the existing window",
  );
  await sibling.client.search("second cancel recall", "memories", 3);
  assert.deepEqual(legTypes(calls[1]!), ["lex"]);
  now += first.internals.daemonCongestionWindowMs + 1;
  await sibling.client.search("third cancel recall", "memories", 3);
  assert.deepEqual(legTypes(calls[2]!), ["lex", "vec", "hyde"]);
});

test("a hybrid query still running at the slow mark is abandoned and answered lex-only (#3752)", async () => {
  const calls: CapturedCall[] = [];
  let hybridAborted = false;
  const { client, internals } = makeClient((name, args, _timeout, signal) => {
    calls.push({ name, args });
    if (calls.length > 1) return Promise.resolve(mcpOk([{ path: `lex${calls.length}.md` }]));
    // A congested backend: the model-backed query never finishes on its own.
    return new Promise<McpToolResult>((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        hybridAborted = true;
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  });
  internals.daemonSlowHybridHedge = true;

  const results = await client.search("stuck hybrid", "memories", 3);
  assert.equal(hybridAborted, true, "the stuck hybrid call is cancelled at the slow mark");
  assert.deepEqual(legTypes(calls[0]!), ["lex", "vec", "hyde"]);
  assert.deepEqual(legTypes(calls[1]!), ["lex"]);
  assert.equal(calls[1]!.args.rerank, false);
  assert.deepEqual(results.map((r) => r.path), ["lex2.md"]);
  assert.ok(daemonCongestionForTest.get(internals.daemonSession) > performance.now() - 1, "window opened");

  await client.search("next query", "memories", 3);
  assert.deepEqual(legTypes(calls[2]!), ["lex"]);
});

test("with the hedge off (default), a slow hybrid query still returns its own results", async () => {
  const calls: CapturedCall[] = [];
  const { client } = makeClient(async (name, args, _timeout, signal) => {
    calls.push({ name, args });
    await sleep(80, undefined, { signal }); // past the 50 ms slow mark; a hedge would abort it
    return mcpOk([{ path: "hybrid.md" }]);
  });
  const results = await client.search("slow but healthy", "memories", 3);
  assert.deepEqual(results.map((r) => r.path), ["hybrid.md"]);
  assert.equal(calls.length, 1, "no lex fallback call");
  assert.deepEqual(legTypes(calls[0]!), ["lex", "vec", "hyde"]);
});

test("a caller abort during a slow hybrid query still rejects instead of hedging", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient((name, args, _timeout, signal) => {
    calls.push({ name, args });
    return new Promise<McpToolResult>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  });
  internals.daemonSlowQueryMs = 10_000;

  const ac = new AbortController();
  const pending = client.search("caller gives up", "memories", 3, undefined, { signal: ac.signal });
  await sleep(20);
  ac.abort();
  await assert.rejects(pending, (err: Error) => err.name === "AbortError");
  assert.equal(calls.length, 1, "no lex fallback after the caller left");
});

/** First call hangs until its signal fires; later calls answer at once. */
function hangingFirstCall(calls: CapturedCall[]): CallToolFn {
  return async (name, args, _timeout, signal) => {
    calls.push({ name, args });
    if (calls.length === 1) await sleep(10_000, undefined, { signal });
    return mcpOk([{ path: `r${calls.length}.md` }]);
  };
}

test("a hybrid query killed by its deadline degrades the next search, even below the slow mark", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient(hangingFirstCall(calls));
  // The production shape: the recall fetch deadline (2 s) sits far below the slow mark (10 s).
  internals.daemonSlowQueryMs = 10_000;

  // Recall joins the deadline with the request signal, as here.
  const signal = AbortSignal.any([new AbortController().signal, AbortSignal.timeout(20)]);
  await assert.rejects(client.search("too slow for recall", "memories", 3, undefined, { signal }), {
    name: "AbortError",
  });
  await sleep(5); // the waiter is released just before the shared call unwinds
  const next = await client.search("next recall", "memories", 3);
  assert.deepEqual(legTypes(calls[1]!), ["lex"]);
  assert.deepEqual(next.map((r) => r.path), ["r2.md"]);
});

test("a caller that walks away early leaves the next search hybrid", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient(hangingFirstCall(calls));
  internals.daemonSlowQueryMs = 10_000;

  const ac = new AbortController();
  const pending = client.search("client disconnects", "memories", 3, undefined, { signal: ac.signal });
  await sleep(20);
  ac.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await client.search("unrelated query", "memories", 3);
  assert.deepEqual(legTypes(calls[1]!), ["lex", "vec", "hyde"]);
});

test("the hedge's lex-only plan reuses the caller's explicit lex entries", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient((name, args, _timeout, signal) => {
    calls.push({ name, args });
    if (calls.length > 1) return Promise.resolve(mcpOk([{ path: "lex.md" }]));
    return new Promise<McpToolResult>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  });
  internals.daemonSlowHybridHedge = true;

  await client.search("deployment", "memories", 3, {
    structuredSearches: [
      { type: "lex", query: "ZX-417" },
      { type: "vec", query: "deployment incident" },
    ],
  });
  assert.deepEqual(calls[1]!.args.searches, [{ type: "lex", query: "ZX-417" }]);
  assert.equal(calls[1]!.args.rerank, false);
});

test("vector search serves the lex leg while the congestion window is open", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient(async (name, args) => {
    calls.push({ name, args });
    return mcpOk([{ path: "v.md" }]);
  });
  daemonCongestionForTest.set(internals.daemonSession, performance.now() + 60_000);

  await client.vectorSearch("vec query", "memories", 3);
  assert.deepEqual(legTypes(calls[0]!), ["lex"]);
  assert.deepEqual(calls[0]!.args.collections, ["memories"]);
  assert.equal(calls[0]!.args.rerank, false); // no options passed — still no rerank
});

/** Rejects as the real session does: before dispatch when the signal is spent, else when it fires. */
function cancellableDaemon(calls: CapturedCall[]): CallToolFn {
  return async (name, args, _timeout, signal) => {
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    calls.push({ name, args });
    if (calls.length === 1) await sleep(10_000, undefined, { signal });
    return mcpOk([{ path: `r${calls.length}.md` }]);
  };
}

async function expiredDeadline(): Promise<AbortSignal> {
  const signal = AbortSignal.timeout(1);
  while (!signal.aborted) await sleep(2);
  return signal;
}

for (const [name, run] of [
  ["vector search", (c: QmdClient, signal: AbortSignal) => c.vectorSearch("late", "memories", 3, { signal })],
  ["global search", (c: QmdClient, signal: AbortSignal) => c.searchGlobal("late", 3, { signal })],
] as const) {
  test(`a deadline that expired before ${name} starts opens no congestion window`, async () => {
    const { client, internals } = makeClient(cancellableDaemon([]));
    internals.daemonSlowQueryMs = 10_000;
    await assert.rejects(run(client, await expiredDeadline()), { name: "AbortError" });
    assert.equal(daemonCongestionForTest.get(internals.daemonSession), 0);
  });

  test(`a deadline that kills a running ${name} still opens the congestion window`, async () => {
    const { client, internals } = makeClient(cancellableDaemon([]));
    internals.daemonSlowQueryMs = 10_000;
    await assert.rejects(run(client, AbortSignal.timeout(20)), { name: "AbortError" });
    assert.ok(daemonCongestionForTest.get(internals.daemonSession) > performance.now());
  });
}

test("a deadline on a lex-only plan is no evidence about the models", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient(cancellableDaemon(calls));
  internals.daemonSlowQueryMs = 10_000;
  const lexOnly = { structuredSearches: [{ type: "lex" as const, query: "ZX-417" }], rerank: false };
  await assert.rejects(
    client.search("ZX-417", "memories", 3, lexOnly, { signal: AbortSignal.timeout(20) }),
    { name: "AbortError" },
  );
  await sleep(5);
  assert.deepEqual(legTypes(calls[0]!), ["lex"]);
  assert.equal(daemonCongestionForTest.get(internals.daemonSession), 0);
});

test("a deadline marks the session that ran the query, not its replacement", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient(cancellableDaemon(calls));
  internals.daemonSlowQueryMs = 10_000;
  const old = internals.daemonSession;
  const deadline = new AbortController();
  const pending = client.vectorSearch("in flight", "memories", 3, { signal: deadline.signal });
  while (calls.length === 0) await sleep(1);
  // SAFETY: a second fake session, used only as a congestion-map key.
  internals.daemonSession = { isActive: () => true, callTool: cancellableDaemon([]) } as never;
  deadline.abort(new DOMException("deadline", "TimeoutError"));
  await assert.rejects(pending, { name: "AbortError" });
  assert.ok(daemonCongestionForTest.get(old) > performance.now());
  assert.equal(daemonCongestionForTest.get(internals.daemonSession), 0);
});

test("an index update that interrupts a lexical search marks its session and does not throw", async () => {
  const calls: CapturedCall[] = [];
  const { client, internals } = makeClient(cancellableDaemon(calls));
  // The subprocess fallback is not under test; it must not reach a real qmd.
  internals.available = false;
  const pending = client.bm25Search("ZX-417", "memories", 3);
  while (calls.length === 0) await sleep(1);
  qmdIndexMutationForTest.started();
  try {
    assert.deepEqual(await pending, []);
  } finally {
    qmdIndexMutationForTest.ended();
  }
  assert.ok(daemonCongestionForTest.get(internals.daemonSession) > performance.now());
});
