import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import {
  RemnicClient,
  RemnicHttpError,
  RemnicRequestAbortedError,
  chunkObservePayload,
  isTransientNetworkError,
  type ObserveCheckpoint,
  type ObserveMessage,
} from "./client.js";
import type { RemnicPiConfig } from "./config.js";

test("RemnicClient reports request timeouts with actionable context", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
    });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient({ ...baseConfig(), requestTimeoutMs: 1 });

  await assert.rejects(
    () => client.health(),
    /Remnic request timed out after 1ms/,
  );
});

test("RemnicClient allows startup callers to use a shorter timeout", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
    });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient({ ...baseConfig(), requestTimeoutMs: 60000 });

  await assert.rejects(
    () => client.health({ timeoutMs: 2 }),
    /Remnic request timed out after 2ms/,
  );
});

test("RemnicClient rejects invalid timeout overrides", async () => {
  const client = new RemnicClient(baseConfig());

  for (const timeoutMs of [0, -1, Number.NaN, 1.5]) {
    await assert.rejects(
      () => client.health({ timeoutMs }),
      /Request timeoutMs must be a positive integer/,
    );
  }
});

test("RemnicClient forwards caller aborts to MCP tool requests", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
    });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const controller = new AbortController();
  const client = new RemnicClient({ ...baseConfig(), requestTimeoutMs: 100 });
  const request = client.mcpTool("remnic.recall", {}, { signal: controller.signal });
  controller.abort();

  await assert.rejects(
    () => request,
    (err) => {
      assert.ok(err instanceof RemnicRequestAbortedError);
      return true;
    },
  );
});

test("RemnicClient forwards caller aborts to observe requests", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
    });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const controller = new AbortController();
  const client = new RemnicClient({ ...baseConfig(), requestTimeoutMs: 100 });
  const request = client.observe("session", "/cwd", [{ role: "user", content: "observe" }], {
    signal: controller.signal,
  });
  controller.abort();

  await assert.rejects(
    () => request,
    (err) => {
      assert.ok(err instanceof RemnicRequestAbortedError);
      return true;
    },
  );
});

test("observe sends a stable idempotency key and reuses it on a retry", async (t) => {
  const originalFetch = globalThis.fetch;
  const bodies: string[] = [];
  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    bodies.push(String(init?.body ?? ""));
    calls += 1;
    if (calls === 1) throw new Error("fetch failed");
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const client = new RemnicClient({ ...baseConfig() });
  await client.observe("session", "/cwd", [{ role: "user", content: "observe" }], { timeoutMs: 5000, maxRetries: 1 });
  assert.equal(bodies.length, 2);
  const first = JSON.parse(bodies[0] ?? "");
  const second = JSON.parse(bodies[1] ?? "");
  assert.ok(first.idempotencyKey);
  assert.equal(second.idempotencyKey, first.idempotencyKey);
});

test("a timed-out observe is replayed under its replay nonce, and a new observe mints a new key", async (t) => {
  const originalFetch = globalThis.fetch;
  const bodies: string[] = [];
  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    bodies.push(String(init?.body ?? ""));
    calls += 1;
    if (calls === 1) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
        });
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const client = new RemnicClient({ ...baseConfig() });
  const messages = [{ role: "user" as const, content: "observe" }];
  // The caller owns the replay identity (the live hook and the outbox persist it), so a
  // replay in a later call or process reuses the key; there is no hidden in-memory map.
  const replayNonce = "33333333-4444-5555-6666-777777777777";
  await assert.rejects(() => client.observe("session", "/cwd", messages, { timeoutMs: 40, maxRetries: 0, replayNonce }));
  await client.observe("session", "/cwd", messages, { timeoutMs: 5000, maxRetries: 0, replayNonce });
  const timedOut = JSON.parse(bodies[0] ?? "");
  const retried = JSON.parse(bodies[1] ?? "");
  assert.equal(retried.idempotencyKey, timedOut.idempotencyKey);
  await client.observe("session", "/cwd", messages, { timeoutMs: 5000, maxRetries: 0 });
  const afterSuccess = JSON.parse(bodies[2] ?? "");
  assert.notEqual(afterSuccess.idempotencyKey, timedOut.idempotencyKey);
});

test("observe bodies stay within observeMaxBytes after the key is added", async (t) => {
  const originalFetch = globalThis.fetch;
  const bodies: string[] = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const cap = 50000;
  const client = new RemnicClient({ ...baseConfig(), observeMaxBytes: cap });
  await client.observe("sess", "/cwd", [{ role: "user", content: "x".repeat(200000) }], { timeoutMs: 5000, maxRetries: 0 });
  assert.ok(bodies.length >= 1);
  const encoder = new TextEncoder();
  for (const body of bodies) {
    assert.ok(encoder.encode(body).length <= cap);
  }
});

function baseConfig(): RemnicPiConfig {
  return {
    remnicDaemonUrl: "http://127.0.0.1:4318",
    recallMode: "auto",
    recallTopK: 8,
    recallBudgetChars: 12000,
    recallEnabled: true,
    observeEnabled: true,
    observeSkipExtraction: false,
    compactionEnabled: true,
    mcpToolsEnabled: true,
    statusEnabled: true,
    requestTimeoutMs: 60000,
    startupRequestTimeoutMs: 1000,
    turnRequestTimeoutMs: 20000,
    firstTurnRecallBudgetMs: 1000,
    observeMaxBytes: 102400,
    observeMaxRetries: 2,
    daemonCooldownMs: 5000,
    recallTimeoutThreshold: 7,
    recallTimeoutWindow: 10,
  };
}

test("RemnicClient preserves HTTP status for non-JSON daemon errors", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());

  await assert.rejects(
    () => client.health(),
    (err) => {
      assert.ok(err instanceof RemnicHttpError);
      assert.equal(err.status, 502);
      assert.match(err.message, /Bad Gateway/);
      return true;
    },
  );
});

test("RemnicClient preserves HTTP status for non-JSON internal server errors", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("Internal Server Error", { status: 500, statusText: "Internal Server Error" });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());

  await assert.rejects(
    () => client.health(),
    (err) => {
      assert.ok(err instanceof RemnicHttpError);
      assert.equal(err.status, 500);
      assert.match(err.message, /Internal Server Error/);
      return true;
    },
  );
});

test("RemnicHttpError carries the daemon's machine-readable error code (issue #2215)", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ ok: false, ready: false, warmupAttempts: 154, lastError: "StartupSyncPendingError", code: "not_ready" }),
      { status: 503, statusText: "Service Unavailable" },
    );
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());

  await assert.rejects(
    () => client.health(),
    (err) => {
      assert.ok(err instanceof RemnicHttpError);
      assert.equal(err.status, 503);
      assert.equal(err.code, "not_ready");
      return true;
    },
  );
});


test("RemnicClient reports invalid JSON clearly for successful daemon responses", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("not-json", { status: 200, statusText: "OK" });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());

  await assert.rejects(
    () => client.health(),
    /Invalid JSON response from Remnic daemon/,
  );
});

// ---------------------------------------------------------------------------
// Issue #3257: liveness probes /engram/v1/live, legacy /health only on 404
// ---------------------------------------------------------------------------

function headerValue(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (Array.isArray(headers)) return headers.find((pair) => pair[0] === name)?.[1];
  return headers[name];
}

test("RemnicClient.live targets /engram/v1/live with the bearer token", async (t) => {
  const originalFetch = globalThis.fetch;
  const seen: Array<{ url: string; auth: string | undefined }> = [];
  globalThis.fetch = async (input, init) => {
    seen.push({ url: String(input), auth: headerValue(init?.headers, "Authorization") });
    return new Response(JSON.stringify({ ok: true, ready: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient({ ...baseConfig(), authToken: "tok" });

  assert.deepEqual(await client.live({ timeoutMs: 1000 }), { ok: true, ready: true });
  assert.deepEqual(seen, [{ url: "http://127.0.0.1:4318/engram/v1/live", auth: "Bearer tok" }]);
});

test("RemnicClient.live falls back to legacy /health only on 404, within one budget", async (t) => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    if (String(input).endsWith("/engram/v1/live")) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());

  assert.deepEqual(await client.live({ timeoutMs: 5000 }), { ok: true });
  assert.deepEqual(urls, [
    "http://127.0.0.1:4318/engram/v1/live",
    "http://127.0.0.1:4318/engram/v1/health",
  ]);
});

test("RemnicClient.live never re-probes 503 not_ready", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ ok: false, ready: false, code: "not_ready" }),
      { status: 503, statusText: "Service Unavailable" },
    );
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());

  await assert.rejects(
    () => client.live({ timeoutMs: 1000 }),
    (err) => {
      assert.ok(err instanceof RemnicHttpError);
      assert.equal(err.status, 503);
      assert.equal(err.code, "not_ready");
      return true;
    },
  );
  assert.equal(calls, 1, "503 must be a final answer with no legacy retry");
});

test("RemnicClient.live surfaces 404 when the legacy path is also missing", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("not found", { status: 404 });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());

  await assert.rejects(
    () => client.live({ timeoutMs: 1000 }),
    (err) => {
      assert.ok(err instanceof RemnicHttpError);
      assert.equal(err.status, 404);
      return true;
    },
  );
});


// ---------------------------------------------------------------------------
// Issue #1600: 413 on large turns — observe chunking & truncation
// ---------------------------------------------------------------------------

test("chunkObservePayload splits a batch that exceeds the byte cap", () => {
  const config = baseConfig();
  const messages: ObserveMessage[] = [
    { role: "assistant", content: "x".repeat(40000) },
    { role: "user", content: "y".repeat(40000) },
    { role: "user", content: "z".repeat(40000) },
  ];
  const chunks = chunkObservePayload(config, "sess", "/cwd", messages, 50000);
  assert.ok(chunks.length >= 2, `expected chunking, got ${chunks.length}`);
  for (const chunk of chunks) {
    const bytes = new TextEncoder().encode(JSON.stringify(chunk)).length;
    assert.ok(bytes <= 50000, `chunk ${bytes} bytes exceeds 50000 cap`);
  }
});

test("chunkObservePayload truncates a single oversized message instead of dropping it", () => {
  const config = baseConfig();
  const huge: ObserveMessage = { role: "assistant", content: "a".repeat(200000) };
  const chunks = chunkObservePayload(config, "sess", "/cwd", [huge], 50000);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].messages.length, 1);
  assert.match(chunks[0].messages[0].content, /\[Remnic observe truncated/);
  const bytes = new TextEncoder().encode(JSON.stringify(chunks[0])).length;
  assert.ok(bytes <= 50000, `truncated chunk ${bytes} exceeds cap`);
});

test("observe chunks an oversize batch into multiple POSTs under the cap (#1600)", async (t) => {
  const originalFetch = globalThis.fetch;
  const bodyBytes: number[] = [];
  globalThis.fetch = async (_input, init) => {
    const body = typeof init?.body === "string" ? init.body : "";
    bodyBytes.push(new TextEncoder().encode(body).length);
    return new Response(JSON.stringify({ count: 1 }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const client = new RemnicClient({ ...baseConfig(), observeMaxBytes: 50000 });
  const messages = Array.from({ length: 5 }, (_, i) => ({
    role: "user" as const,
    content: "x".repeat(20000) + String(i),
  }));
  const result = await client.observe("sess", "/cwd", messages);

  assert.ok(bodyBytes.length >= 2, `expected chunking into multiple POSTs, got ${bodyBytes.length}`);
  for (const b of bodyBytes) assert.ok(b <= 50000, `chunk ${b} exceeds cap`);
  assert.equal(result.count, bodyBytes.length);
});

test("observe 413 error message includes the body size for operator tuning (#1600)", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("request_body_too_large", { status: 413, statusText: "Request Entity Too Large" });
  t.after(() => { globalThis.fetch = originalFetch; });

  const client = new RemnicClient(baseConfig());
  await assert.rejects(
    () => client.observe("sess", "/cwd", [{ role: "user", content: "big" }]),
    (err: unknown) => {
      assert.ok(err instanceof RemnicHttpError, "expected RemnicHttpError");
      assert.equal((err as RemnicHttpError).status, 413);
      assert.match((err as RemnicHttpError).message, /observed body \d+ bytes/);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Issue #1602: transient socket close — observe retries instead of dropping
// ---------------------------------------------------------------------------

test("isTransientNetworkError classifies connection-level failures", () => {
  assert.ok(isTransientNetworkError(new Error("The socket connection was closed unexpectedly.")));
  assert.ok(isTransientNetworkError(new Error("fetch failed: ECONNRESET")));
  assert.ok(isTransientNetworkError(new Error("write EPIPE")));
  assert.ok(!isTransientNetworkError(new RemnicHttpError(500, "boom")));
  assert.ok(!isTransientNetworkError(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
  assert.ok(!isTransientNetworkError(new Error("offline")));
  assert.ok(!isTransientNetworkError("string error"));
});

test("observe retries on transient socket close and succeeds (#1602)", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      throw new Error("The socket connection was closed unexpectedly. For more information, pass \`verbose: true\` in the second argument to fetch()");
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const client = new RemnicClient({ ...baseConfig(), observeMaxRetries: 2 });
  const result = await client.observe("sess", "/cwd", [{ role: "user", content: "hello" }]);

  assert.equal(calls, 2, "first attempt failed transiently, second succeeded");
  assert.deepEqual(result, { ok: true });
});

test("observe does not retry on HTTP 500 (only transient connection errors)", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("Internal Server Error", { status: 500, statusText: "Internal Server Error" });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const client = new RemnicClient({ ...baseConfig(), observeMaxRetries: 3 });
  await assert.rejects(() => client.observe("sess", "/cwd", [{ role: "user", content: "hi" }]));
  assert.equal(calls, 1, "HTTP errors are not retried");
});

test("observe gives up after exhausting the retry budget on repeated transient failures", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("The socket connection was closed unexpectedly.");
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const client = new RemnicClient({ ...baseConfig(), observeMaxRetries: 2 });
  await assert.rejects(
    () => client.observe("sess", "/cwd", [{ role: "user", content: "hi" }]),
    /socket connection was closed/,
  );
  assert.equal(calls, 3, "1 initial + 2 retries");
});

// ---------------------------------------------------------------------------
// Issue #1626: bounded per-turn timeout + daemon-reachability circuit breaker
// ---------------------------------------------------------------------------

test("recall honors a turn-scoped timeout override below the general budget (#1626)", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
      );
    });
  t.after(() => { globalThis.fetch = originalFetch; });

  const client = new RemnicClient({ ...baseConfig(), requestTimeoutMs: 60000 });
  await assert.rejects(
    () => client.recall("query", "sess", "/cwd", { timeoutMs: 40 }),
    /Remnic request timed out after 40ms/,
  );
});

test("circuit breaker reports unreachable during cooldown and recovers (#1626)", () => {
  const client = new RemnicClient(baseConfig());
  assert.ok(client.isReachable(), "fresh client is reachable");
  client.markUnreachable(5000);
  assert.ok(!client.isReachable(), "in cooldown after failure");
  client.markReachable();
  assert.ok(client.isReachable(), "reachable again after success");
});

test("markUnreachableIfGeneration drops stale samples after a newer markReachable", () => {
  const client = new RemnicClient(baseConfig());
  const sample = client.reachabilityGenerationToken();
  client.markUnreachableIfGeneration(sample, 5000);
  assert.ok(!client.isReachable(), "matching generation still trips");
  client.markReachable();
  assert.ok(client.isReachable(), "success clears the breaker");
  client.markUnreachableIfGeneration(sample, 5000);
  assert.ok(client.isReachable(), "stale generation after success does not trip");
  const fresh = client.reachabilityGenerationToken();
  client.markUnreachableIfGeneration(fresh, 5000);
  assert.ok(!client.isReachable(), "a fresh sample after success still trips");
});



test("truncateObserveMessage drops bulky rawContent and parts so the chunk fits (#1600, review cursor+codex)", () => {
  const config = baseConfig();
  // A live Pi observe message carries the full original payload in rawContent
  // and parsed parts — both dominate the serialized size.
  const huge: ObserveMessage = {
    role: "assistant",
    content: "small rendered text",
    rawContent: { big: "x".repeat(200000) },
    parts: [{ kind: "tool_result", payload: { output: "y".repeat(200000) } }],
  };
  const chunks = chunkObservePayload(config, "sess", "/cwd", [huge], 50000);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].messages.length, 1);
  const out = chunks[0].messages[0];
  assert.match(out.content, /\[Remnic observe truncated/);
  assert.equal(out.rawContent, undefined, "rawContent must be dropped on truncation");
  assert.equal(out.parts, undefined, "parts must be dropped on truncation");
  const bytes = new TextEncoder().encode(JSON.stringify(chunks[0])).length;
  assert.ok(bytes <= 50000, `truncated chunk ${bytes} exceeds cap even after dropping raw fields`);
});

test("chunkObservePayload never overshoots the cap once array commas are counted (review cursor)", () => {
  const config = baseConfig();
  // Many small messages near the cap boundary exercise the comma accounting.
  const messages: ObserveMessage[] = Array.from({ length: 200 }, (_, i) => ({
    role: "user" as const,
    content: "m" + String(i).padStart(3, "0"),
  }));
  const chunks = chunkObservePayload(config, "sess", "/cwd", messages, 3000);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    const bytes = new TextEncoder().encode(JSON.stringify(chunk)).length;
    assert.ok(bytes <= 3000, `chunk ${bytes} bytes exceeds 3000 cap`);
  }
});

// ---------------------------------------------------------------------------
// Review (cursor + codex): retries must share one deadline; single-chunk
// observe must use the turn budget, not the 60s general budget (#1602/#1626).
// ---------------------------------------------------------------------------

test("requestWithRetry keeps retries within the shared per-turn budget instead of a fresh timeout per attempt (#1602/#1626, review cursor+codex)", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("The socket connection was closed unexpectedly.");
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  // Budget (50ms) is smaller than the first exponential backoff (200ms), so a
  // retry would already be past the deadline. The old code retried with a fresh
  // full timeout each attempt; the new code aborts before the retry.
  const client = new RemnicClient({ ...baseConfig(), observeMaxRetries: 3 });
  await assert.rejects(
    () => client.recall("query", "sess", "/cwd", { timeoutMs: 50, maxRetries: 3 }),
    /exceeded the 50ms budget before retry/,
  );
  assert.equal(calls, 1, "the shared deadline stopped further retries instead of looping");
});

test("single-chunk observe is bounded by the turn budget, not the general request budget (#1626, review cursor)", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
      );
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  // General budget 60s, turn budget 30ms. A single small message must time out
  // at the TURN budget (30ms), proving the single-chunk path no longer falls
  // back to the 60s general budget the way the multi-chunk path never did.
  const client = new RemnicClient({ ...baseConfig(), requestTimeoutMs: 60000, turnRequestTimeoutMs: 30 });
  await assert.rejects(
    () => client.observe("sess", "/cwd", [{ role: "user", content: "hi" }]),
    /Remnic request timed out after 30ms/,
  );
  assert.equal(calls, 1);
});

test("chunkObservePayload truncates oversize messages even when the per-message budget is tiny (review cursor)", () => {
  const config = baseConfig();
  // Tight cap chosen so the envelope overhead leaves a small-but-positive
  // per-message budget (<=1024). Previously this returned ONE untruncated
  // envelope and could overshoot the cap; now each message is truncated/packed.
  const huge: ObserveMessage = { role: "assistant", content: "a".repeat(50000) };
  const chunks = chunkObservePayload(config, "sess", "/cwd", [huge], 800);
  assert.ok(chunks.length >= 1);
  for (const chunk of chunks) {
    const bytes = new TextEncoder().encode(JSON.stringify(chunk)).length;
    assert.ok(bytes <= 800, `truncated chunk ${bytes} bytes exceeds 800 cap`);
  }
  assert.match(
    chunks[0].messages[0].content,
    /\[Remnic observe truncated/,
    "oversize message was truncated rather than passed through",
  );
});

test("requestWithRetry bails before the backoff sleep when the budget is smaller than the backoff (review cursor)", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("The socket connection was closed unexpectedly.");
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const client = new RemnicClient({ ...baseConfig(), observeMaxRetries: 3 });
  // Budget (50ms) is far below the first 200ms exponential backoff. The old
  // code slept the full 200ms before detecting the overshoot; the fix checks
  // before sleeping, so we bail in well under the backoff.
  const start = Date.now();
  await assert.rejects(
    () => client.recall("query", "sess", "/cwd", { timeoutMs: 50, maxRetries: 3 }),
    /exceeded the 50ms budget before retry/,
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 150, `bailed before the 200ms backoff (elapsed ${elapsed}ms)`);
  assert.equal(calls, 1);
});

test("recall shares a per-turn deadline across retries even when the caller omits timeoutMs (review cursor)", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("The socket connection was closed unexpectedly.");
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const client = new RemnicClient({ ...baseConfig(), turnRequestTimeoutMs: 50, observeMaxRetries: 3 });
  await assert.rejects(
    () => client.recall("query", "sess", "/cwd"),
    /exceeded the 50ms budget before retry/,
  );
  assert.equal(calls, 1, "recall defaulted to the turn budget and stopped retries instead of looping unbounded");
});

type ObserveBodySpy = {
  idempotencyKey?: string;
  messages?: Array<{ content?: string }>;
};

test("observe bodies carry a per-call random idempotencyKey that a replay nonce pins", async (t) => {
  const originalFetch = globalThis.fetch;
  const bodies: ObserveBodySpy[] = [];
  globalThis.fetch = async (_input, init) => {
    // SAFETY: this test's own fetch mock serialized the observe request body; the
    // spy only reads idempotencyKey/messages and every read is asserted.
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as ObserveBodySpy);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());
  const message: ObserveMessage = { role: "user", content: "yes" };
  // Two genuinely separate identical turns ("yes" twice) must NOT share an
  // identity, or the daemon's idempotency record would drop the second as a replay.
  await client.observe("sess-a", "/tmp/work", [message]);
  await client.observe("sess-a", "/tmp/work", [message]);
  assert.match(String(bodies[0].idempotencyKey), /^obs-[0-9a-f-]{36}-[0-9a-f]{16}$/);
  assert.notEqual(bodies[0].idempotencyKey, bodies[1].idempotencyKey, "separate identical turns get distinct keys");

  // A replay of the SAME enqueued entry reuses its nonce, so key and body match.
  const nonce = "11111111-2222-3333-4444-555555555555";
  await client.observe("sess-a", "/tmp/work", [message], { replayNonce: nonce });
  await client.observe("sess-a", "/tmp/work", [message], { replayNonce: nonce });
  assert.equal(bodies[2].idempotencyKey, bodies[3].idempotencyKey, "same nonce + same payload => same key");

  // Same nonce but a re-split/different payload must not reuse a key (server would answer a payload conflict).
  await client.observe("sess-a", "/tmp/work", [{ role: "user", content: "different" }], { replayNonce: nonce });
  assert.notEqual(bodies[3].idempotencyKey, bodies[4].idempotencyKey, "same nonce + different payload => different key");
});

test("chunked observe assigns distinct keys per chunk, stable under the same replay nonce", () => {
  const messages: ObserveMessage[] = Array.from({ length: 40 }, (_, i) => ({
    role: "user" as const,
    content: `message-${i} ${"x".repeat(120)}`,
  }));
  const config = baseConfig();
  const nonce = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const chunks = chunkObservePayload(config, "sess-a", "/tmp/work", messages, 2048, nonce);
  assert.ok(chunks.length > 1, "test payload must split into multiple chunks");
  const keys = chunks.map((chunk) => chunk.idempotencyKey);
  assert.equal(new Set(keys).size, keys.length, "each chunk has its own identity");
  const again = chunkObservePayload(config, "sess-a", "/tmp/work", messages, 2048, nonce);
  assert.deepEqual(keys, again.map((chunk) => chunk.idempotencyKey), "keys are stable for a replay of the same entry");
  const other = chunkObservePayload(config, "sess-a", "/tmp/work", messages, 2048, "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee");
  assert.notDeepEqual(keys, other.map((chunk) => chunk.idempotencyKey), "a different enqueued entry never shares keys");
  for (const chunk of chunks) {
    const bytes = Buffer.byteLength(JSON.stringify(chunk), "utf8");
    assert.ok(bytes <= 2048, `chunk with key stays within the byte budget (${bytes})`);
  }
});

test("changed or corrupt observe checkpoints cannot skip unacknowledged messages", async (t) => {
  const client = new RemnicClient(baseConfig());
  const messages: ObserveMessage[] = Array.from({ length: 3 }, () => ({ role: "user", content: "x".repeat(600) }));
  const options = { replayNonce: "stable", maxBytes: 1024 };
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests += 1;
    return new Response("{}", { status: 202 });
  });
  const checkpoints: ObserveCheckpoint[] = [];
  await client.observe("s", "/tmp", messages, { ...options, onCheckpoint: (value) => checkpoints.push(value) });
  assert.equal(checkpoints.length, 2);
  const checkpoint = checkpoints[0];
  for (const override of [
    { checkpoint: { ...checkpoint, completed: 2 } },
    { checkpoint: { ...checkpoint, completed: 3 } },
    { checkpoint, principal: "different" },
    { checkpoint, replayNonce: "changed" },
  ]) {
    requests = 0;
    await client.observe("s", "/tmp", messages, { ...options, ...override });
    assert.equal(requests, 3);
  }
});

test("#3381: identical chunks of one observe get distinct keys of unchanged length", () => {
  // Only one of these messages fits per 2048-byte chunk, so the observe splits
  // into two byte-identical chunks under one nonce.
  const message: ObserveMessage = { role: "assistant", content: `same tool output ${"y".repeat(1200)}` };
  const nonce = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const chunks = chunkObservePayload(baseConfig(), "sess-a", "/tmp/work", [message, message], 2048, nonce);
  assert.equal(chunks.length, 2, "the observe must split into two chunks");
  assert.deepEqual(chunks[0].messages, chunks[1].messages, "the chunks carry the same messages");
  const [first, second] = chunks.map((chunk) => String(chunk.idempotencyKey));
  assert.notEqual(first, second, "the daemon would drop the second identical chunk as a replay of the first");
  for (const key of [first, second]) {
    assert.match(key, /^obs-[0-9a-f-]{36}-[0-9a-f]{16}$/, "the key keeps its fixed obs-<nonce>-<16 hex> shape");
  }
});

test("RemnicHttpError carries the server's retry-after hint", async (t) => {
  const originalFetch = globalThis.fetch;
  let call = 0;
  globalThis.fetch = async () => {
    call += 1;
    if (call === 1) {
      return new Response(JSON.stringify({ error: "at capacity", code: "capture_capacity_exceeded" }), {
        status: 503,
        headers: { "retry-after": "5" },
      });
    }
    return new Response(JSON.stringify({ error: "at capacity", code: "capture_capacity_exceeded" }), { status: 503 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());
  try {
    await client.observe("sess-a", "/tmp/work", [{ role: "user", content: "m1" }]);
    assert.fail("expected the 503 to throw");
  } catch (err) {
    if (!(err instanceof RemnicHttpError)) throw err;
    assert.equal(err.status, 503);
    assert.equal(err.code, "capture_capacity_exceeded");
    assert.equal(err.retryAfterMs, 5000, "integer-seconds retry-after is parsed to ms");
  }
  try {
    await client.observe("sess-a", "/tmp/work", [{ role: "user", content: "m1" }]);
    assert.fail("expected the 503 to throw");
  } catch (err) {
    if (!(err instanceof RemnicHttpError)) throw err;
    assert.equal(err.retryAfterMs, undefined, "no header ⇒ no hint");
  }
});

// ---------------------------------------------------------------------------
// Issue #3460: configured principal is sent as x-engram-principal
// ---------------------------------------------------------------------------

test("RemnicClient sends x-engram-principal when config.principal is set", async (t) => {
  const originalFetch = globalThis.fetch;
  const seen: Array<{ principal: string | undefined }> = [];
  globalThis.fetch = async (_input, init) => {
    seen.push({ principal: headerValue(init?.headers, "x-engram-principal") });
    return new Response(JSON.stringify({ ok: true, ready: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient({ ...baseConfig(), principal: "lane-a@host-b" });
  await client.live({ timeoutMs: 1000 });
  assert.deepEqual(seen, [{ principal: "lane-a@host-b" }]);
});

test("RemnicClient omits x-engram-principal when config.principal is unset", async (t) => {
  const originalFetch = globalThis.fetch;
  const seen: Array<{ principal: string | undefined }> = [];
  globalThis.fetch = async (_input, init) => {
    seen.push({ principal: headerValue(init?.headers, "x-engram-principal") });
    return new Response(JSON.stringify({ ok: true, ready: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());
  await client.live({ timeoutMs: 1000 });
  assert.deepEqual(seen, [{ principal: undefined }]);
});

test("RemnicClient.setCodingContext posts the resolved context to /engram/v1/coding-context", async (t) => {
  const originalFetch = globalThis.fetch;
  const seen: Array<{ url: string; method: string | undefined; body: unknown }> = [];
  globalThis.fetch = async (input, init) => {
    seen.push({ url: String(input), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());
  const codingContext = { projectId: "origin:aaaa0001", branch: "main", rootPath: "/repo/a", defaultBranch: "main" };
  await client.setCodingContext("sess-1", codingContext, { timeoutMs: 1000 });
  assert.deepEqual(seen, [{
    url: "http://127.0.0.1:4318/engram/v1/coding-context",
    method: "POST",
    body: { sessionKey: "sess-1", codingContext },
  }]);
});

test("RemnicClient.setCodingContext posts null to clear the attached context", async (t) => {
  const originalFetch = globalThis.fetch;
  const seen: Array<{ body: unknown }> = [];
  globalThis.fetch = async (_input, init) => {
    seen.push({ body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());
  await client.setCodingContext("sess-1", null, { timeoutMs: 1000 });
  assert.deepEqual(seen, [{ body: { sessionKey: "sess-1", codingContext: null } }]);
});

test("RemnicClient fails closed on daemon redirects instead of forwarding the bearer token", async () => {
  let forwarded = 0;
  const target = http.createServer((_req, res) => {
    forwarded += 1;
    res.writeHead(200);
    res.end("{}");
  });
  const targetListening = Promise.withResolvers<void>();
  target.listen(0, "127.0.0.1", () => targetListening.resolve());
  await targetListening.promise;
  // SAFETY: both servers listen on 127.0.0.1 TCP sockets, so address() is an
  // AddressInfo, never a string or null, once the listening callback fired.
  const targetPort = (target.address() as AddressInfo).port;
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/moved` });
    res.end();
  });
  const serverListening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => serverListening.resolve());
  await serverListening.promise;
  // SAFETY: same as above — a bound TCP listener reports an AddressInfo.
  const port = (server.address() as AddressInfo).port;
  const client = new RemnicClient({ ...baseConfig(), remnicDaemonUrl: `http://127.0.0.1:${port}` });
  try {
    // undici surfaces the refused redirect as TypeError("fetch failed").
    await assert.rejects(() => client.health({ timeoutMs: 5000 }), /fetch failed/);
    assert.equal(forwarded, 0, "redirect target must never receive the request");
  } finally {
    server.close();
    target.close();
  }
});

// ---------------------------------------------------------------------------
// Issue #3499: the client publishes its request budget to the daemon so a cold
// recall degrades (or fails fast) INSIDE the window instead of burning the
// daemon's own ceiling after the client disconnected.
// ---------------------------------------------------------------------------

type RecallBodySpy = {
  query?: string;
  deadlineMs?: number;
};

test("recall publishes deadlineMs inside the request budget so the daemon answers before the client aborts (#3499)", async (t) => {
  const originalFetch = globalThis.fetch;
  const bodies: RecallBodySpy[] = [];
  globalThis.fetch = async (_input, init) => {
    // SAFETY: this test's own fetch mock serialized the recall body; the spy
    // only reads query/deadlineMs and every read is asserted.
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as RecallBodySpy);
    return new Response(JSON.stringify({ context: "ctx" }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient(baseConfig());
  const before = Date.now();
  await client.recall("q", "sess", "/cwd", { timeoutMs: 60_000 });
  const deadlineMs = Number(bodies[0].deadlineMs);
  assert.ok(
    Number.isFinite(deadlineMs),
    "recall body must publish deadlineMs to the daemon",
  );
  // The published deadline lands BEFORE the client's own abort at
  // before+60_000 so the daemon's degraded response can still reach us.
  assert.ok(
    deadlineMs > before && deadlineMs < before + 60_000,
    `deadlineMs ${String(deadlineMs)} must sit inside the request budget`,
  );
  assert.ok(
    before + 60_000 - deadlineMs <= 5_000,
    `egress reserve must be small (got ${String(before + 60_000 - deadlineMs)}ms)`,
  );
});

type McpCallSpy = {
  params?: { name?: string; arguments?: { deadlineMs?: number } };
};

test("mcpTool publishes deadlineMs in arguments for recall tools but not xray or store (#3499)", async (t) => {
  const originalFetch = globalThis.fetch;
  const bodies: McpCallSpy[] = [];
  globalThis.fetch = async (_input, init) => {
    // SAFETY: this test's own fetch mock serialized the tools/call envelope; the
    // spy only reads params.name/params.arguments.deadlineMs and every read is
    // asserted.
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as McpCallSpy);
    return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient({ ...baseConfig(), requestTimeoutMs: 60_000 });
  const before = Date.now();
  await client.mcpTool("remnic.recall", { query: "q" });
  await client.mcpTool("remnic.recall_xray", { query: "q" });
  await client.mcpTool("remnic.memory_store", { content: "m" });

  const recallDeadlineMs = Number(bodies[0].params?.arguments?.deadlineMs);
  assert.ok(
    Number.isFinite(recallDeadlineMs),
    "remnic.recall tools/call must publish deadlineMs",
  );
  assert.ok(
    recallDeadlineMs > before && recallDeadlineMs < before + 60_000,
    `recall deadlineMs ${String(recallDeadlineMs)} must sit inside the request budget`,
  );
  assert.equal(
    bodies[1].params?.arguments?.deadlineMs,
    undefined,
    "recall_xray uses a strict schema without deadlineMs — injecting it would break the op",
  );
  assert.equal(
    bodies[2].params?.arguments?.deadlineMs,
    undefined,
    "store retries keep their full timeout per attempt — no shared recall deadline",
  );
});

test("mcpTool keeps a tighter caller deadlineMs and caps a looser one at the client budget (#3499)", async (t) => {
  const originalFetch = globalThis.fetch;
  const bodies: McpCallSpy[] = [];
  globalThis.fetch = async (_input, init) => {
    // SAFETY: same spy contract as the test above — only
    // params.name/params.arguments.deadlineMs are read and every read is asserted.
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as McpCallSpy);
    return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const client = new RemnicClient({ ...baseConfig(), requestTimeoutMs: 60_000 });
  const before = Date.now();
  const tighter = before + 10_000;
  const looser = before + 120_000;
  await client.mcpTool("remnic.recall", { query: "q", deadlineMs: tighter });
  await client.mcpTool("remnic.recall", { query: "q", deadlineMs: looser });
  await client.mcpTool("remnic.recall", { query: "q", deadlineMs: "soon" });
  await client.mcpTool("remnic.recall", { query: "q", deadlineMs: 10_000 });
  await client.mcpTool("remnic.recall", { query: "q", deadlineMs: 120_000 });

  assert.equal(
    bodies[0].params?.arguments?.deadlineMs,
    tighter,
    "a tighter caller-supplied deadlineMs must survive — the client stops waiting sooner anyway",
  );
  const cappedDeadlineMs = Number(bodies[1].params?.arguments?.deadlineMs);
  assert.ok(
    Number.isFinite(cappedDeadlineMs),
    "a looser caller deadlineMs must still publish a deadline",
  );
  assert.ok(
    cappedDeadlineMs > before && cappedDeadlineMs < before + 60_000 && cappedDeadlineMs < looser,
    `looser caller deadlineMs must be capped at the client budget (got ${String(cappedDeadlineMs)})`,
  );
  const invalidDeadlineMs = Number(bodies[2].params?.arguments?.deadlineMs);
  assert.ok(
    invalidDeadlineMs > before && invalidDeadlineMs < before + 60_000,
    `a non-numeric deadlineMs must be replaced by the client deadline (got ${String(invalidDeadlineMs)})`,
  );
  const relativeTighterMs = Number(bodies[3].params?.arguments?.deadlineMs);
  assert.ok(
    relativeTighterMs >= before + 9_000 && relativeTighterMs < before + 11_000,
    `a relative caller budget below the epoch floor normalizes to now+budget (got ${String(relativeTighterMs)})`,
  );
  const relativeLooserMs = Number(bodies[4].params?.arguments?.deadlineMs);
  assert.ok(
    relativeLooserMs > before && relativeLooserMs < before + 60_000,
    `a relative caller budget looser than the client budget is capped at the client deadline (got ${String(relativeLooserMs)})`,
  );
});
