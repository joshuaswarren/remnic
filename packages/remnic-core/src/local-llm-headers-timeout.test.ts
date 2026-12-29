import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import {
  Agent,
  EnvHttpProxyAgent,
  ProxyAgent,
  fetch as undiciFetch,
  getGlobalDispatcher,
  setGlobalDispatcher,
} from "undici";

import { LocalLlmClient } from "./local-llm.js";
import {
  classifyLocalLlmRejected,
  isParameterConfigRejection,
  LocalLlmRejectedError,
} from "./extraction-error-classification.js";
import { probeFetch, type LocalLlmChatCompletionOptions } from "./local-llm-helpers.js";
import { resetLocalLlmRateLimitStateForTests } from "./local-llm-rate-limit.js";
import { classifyAnalysisProviderError } from "./activity/timeline/analysis-provider.js";
import { ChatTransport, EXTRACTION_MIN_TRANSPORT_BUDGET_MS, isInvalidDispatcherArg, resolveProxyEnv, routeBudgets } from "./local-llm-transport.js";
import { initLogger, resetLogger } from "./logger.js";
import type { PluginConfig } from "./types.js";

/**
 * Issue #2148: `localLlmTimeoutMs` above 300s was dead letter.
 *
 * Node's global fetch runs on undici, whose default `headersTimeout` is
 * 300s. A non-streaming completion emits its response headers only after
 * generation finishes, so every completion slower than five minutes died
 * with a bare `fetch failed` no matter how large the configured budget was.
 *
 * The fix hands the chat fetch an undici `Agent` whose header/body
 * inactivity budgets track `localLlmTimeoutMs`. These tests pin the three
 * links in that chain: the dispatcher is passed, the runtime honors a
 * passed dispatcher, and the dispatcher carries the configured budget.
 *
 * These are integration tests over a real socket: the behavior under test
 * IS undici's wall-clock inactivity timer, which fake timers cannot drive.
 * Delays are kept small, and every budget/delay pair leaves ~1s of room
 * because undici's timer wheel is coarse (a sub-second budget can fire up
 * to roughly a second late).
 */

function createConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
  return {
    localLlmEnabled: true,
    localLlmModel: "test-local-model",
    localLlmUrl: "http://127.0.0.1:1234",
    localLlmTimeoutMs: 1_000,
    localLlmRetry5xxCount: 0,
    localLlmRetryBackoffMs: 1,
    localLlmHeaders: {},
    localLlmApiKey: undefined,
    localLlmAuthHeader: false,
    localLlm400TripThreshold: 3,
    localLlm400CooldownMs: 60_000,
    debug: false,
    localLlmReasoningEffort: "none",
    slowLogEnabled: false,
    slowLogThresholdMs: 1_000,
    ...overrides,
  } as unknown as PluginConfig;
}

function primeClient(client: LocalLlmClient): void {
  // Pin the health probe so chatCompletion() reaches the fetch under test.
  const internals = client as unknown as {
    isAvailable: boolean;
    lastHealthCheck: number;
    detectedType: string | null;
  };
  internals.isAvailable = true;
  internals.lastHealthCheck = Date.now();
  internals.detectedType = "generic";
}

function clientIsAvailable(client: LocalLlmClient): boolean {
  const internals = client as unknown as { isAvailable: boolean };
  return internals.isAvailable;
}

/** Test seam: the pool is private, but its budget is what we assert on. */
function dispatcherOf(client: LocalLlmClient): Agent {
  const seam = client as unknown as {
    chatTransport: ChatTransport;
    config: PluginConfig;
  };
  const dispatcher = seam.chatTransport.dispatcherFor(seam.config.localLlmTimeoutMs);
  // The direct/plain path returns the widened Agent; the proxyline chain
  // returns a ProxyAgent, which its own test covers.
  assert.ok(dispatcher instanceof Agent, "expected a widened pool under the default global dispatcher");
  return dispatcher;
}

function undiciErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object" || !("cause" in err)) return undefined;
  const cause = err.cause;
  if (!cause || typeof cause !== "object" || !("code" in cause)) return undefined;
  return typeof cause.code === "string" ? cause.code : undefined;
}

function dispatcherOfInit(init: unknown): unknown {
  if (!init || typeof init !== "object" || !("dispatcher" in init)) return undefined;
  return init.dispatcher;
}

/** Server that withholds response headers for `delayMs`, then answers. */
async function startSlowHeaderServer(delayMs: number): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const pending = new Set<NodeJS.Timeout>();
  const server = http.createServer((_req, res) => {
    const timer = setTimeout(() => {
      pending.delete(timer);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "slow but complete" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    }, delayMs);
    pending.add(timer);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: async () => {
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startTricklingBodyServer(chunkIntervalMs: number, status = 200): Promise<{
  url: string;
  requestBodies: string[];
  close: () => Promise<void>;
}> {
  const pending = new Set<NodeJS.Timeout>();
  const requestBodies: string[] = [];
  const payload = JSON.stringify({
    choices: [{ message: { content: "late completion" } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  const chunkSize = Math.ceil(payload.length / 16);
  const chunks = Array.from(
    { length: 16 },
    (_, index) => payload.slice(index * chunkSize, (index + 1) * chunkSize),
  ).filter((chunk) => chunk.length > 0);
  const server = http.createServer((req, res) => {
    let requestBody = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      requestBody += chunk;
    });
    req.on("end", () => {
      requestBodies.push(requestBody);
      res.writeHead(status, { "content-type": "application/json" });
      res.flushHeaders();
      let index = 0;
      const interval = setInterval(() => {
        const chunk = chunks[index];
        index += 1;
        if (chunk !== undefined) res.write(chunk);
        if (index >= chunks.length) {
          clearInterval(interval);
          pending.delete(interval);
          res.end();
        }
      }, chunkIntervalMs);
      pending.add(interval);
      res.once("close", () => {
        clearInterval(interval);
        pending.delete(interval);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requestBodies,
    close: async () => {
      for (const interval of pending) clearInterval(interval);
      pending.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("chat completion passes an undici dispatcher to fetch", async () => {
  const original = globalThis.fetch;
  let seenDispatcher: unknown;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    seenDispatcher = dispatcherOfInit(init);
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const client = new LocalLlmClient(createConfig());
    primeClient(client);
    const result = await client.chatCompletion([
      { role: "user", content: "hello" },
    ]);
    assert.equal(result?.content, "ok");
    assert.ok(
      seenDispatcher instanceof Agent,
      "chat fetch must carry an undici Agent so headersTimeout tracks localLlmTimeoutMs",
    );
  } finally {
    globalThis.fetch = original;
  }
});

/** finish_reason must land on the failureDiag object the caller handed in, not only on the return value — the extraction diagnostic reads it there after a null or unusable reply. */
test("failureDiag carries the completion's finish_reason (issue #3387)", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  // SAFETY: the stub satisfies the only fetch call this client makes.
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: "partial" }, finish_reason: "length" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const client = new LocalLlmClient(createConfig());

  try {
    primeClient(client);
    const options: LocalLlmChatCompletionOptions = { failureDiag: {} };
    const result = await client.chatCompletion([{ role: "user", content: "test" }], options);
    assert.equal(result?.content, "partial");
    assert.equal(options.failureDiag?.finishReason, "length");
  } finally {
    globalThis.fetch = original;
    await dispatcherOf(client).close();
  }
});

test("runtime honors a per-request dispatcher (regression canary for #2148)", async () => {
  // The fix assumes fetch applies `init.dispatcher`. If a future runtime
  // silently ignores it, the 300s cap returns with no other signal — so
  // assert the mechanism itself rather than trusting it.
  const server = await startSlowHeaderServer(2_500);
  const tight = new Agent({ headersTimeout: 250, bodyTimeout: 250 });
  try {
    await assert.rejects(
      () =>
        fetch(`${server.url}/chat/completions`, {
          dispatcher: tight,
        } as RequestInit & { dispatcher: Agent }),
      (err: unknown) => {
        const code = undiciErrorCode(err);
        assert.equal(
          code,
          "UND_ERR_HEADERS_TIMEOUT",
          `expected the passed dispatcher's headersTimeout to fire, got ${String(code)}`,
        );
        return true;
      },
    );
  } finally {
    await tight.close();
    await server.close();
  }
});

test("client dispatcher carries the configured budget, not undici's default", async () => {
  // One server, two budgets: the only variable is localLlmTimeoutMs.
  const server = await startSlowHeaderServer(2_500);
  const pools: Agent[] = [];
  try {
    const impatient = new LocalLlmClient(createConfig({ localLlmTimeoutMs: 200 }));
    const impatientPool = dispatcherOf(impatient);
    pools.push(impatientPool);
    await assert.rejects(
      () =>
        undiciFetch(`${server.url}/chat/completions`, {
          dispatcher: impatientPool,
        }),
      (err: unknown) => undiciErrorCode(err) === "UND_ERR_HEADERS_TIMEOUT",
      "a 200ms budget must cap the header wait well before the 2.5s response",
    );

    const patient = new LocalLlmClient(createConfig({ localLlmTimeoutMs: 30_000 }));
    const patientPool = dispatcherOf(patient);
    pools.push(patientPool);
    const res = await undiciFetch(`${server.url}/chat/completions`, {
      dispatcher: patientPool,
    });
    assert.equal(res.status, 200);
    await res.body?.cancel();
  } finally {
    // Client-owned pools keep keep-alive sockets open past the request.
    for (const pool of pools) await pool.close();
    await server.close();
  }
});

test("dispatcher is cached per client and rebuilt when the budget changes", async () => {
  const client = new LocalLlmClient(createConfig({ localLlmTimeoutMs: 5_000 }));

  const first = dispatcherOf(client);
  assert.equal(dispatcherOf(client), first, "same budget must reuse one pool");

  const mutable = client as unknown as { config: PluginConfig };
  mutable.config = createConfig({ localLlmTimeoutMs: 9_000 });
  const rebuilt = dispatcherOf(client);
  assert.notEqual(rebuilt, first, "a changed budget must rebuild the pool");

  await first.close();
  await rebuilt.close();
});

test("a completion whose headers lag the request still succeeds", async () => {
  // Scaled-down proxy for the production shape: generation (and therefore
  // the response head) outlasts undici's default cap. Survivable only
  // because the pool now tracks the configured budget.
  const server = await startSlowHeaderServer(700);
  const client = new LocalLlmClient(
    createConfig({ localLlmUrl: server.url, localLlmTimeoutMs: 30_000 }),
  );
  try {
    primeClient(client);
    const result = await client.chatCompletion([
      { role: "user", content: "extract facts" },
    ]);
    assert.equal(result?.content, "slow but complete");
  } finally {
    await dispatcherOf(client).close();
    await server.close();
  }
});

test("the request budget covers a trickling response body", async () => {
  const timeoutMs = 250;
  const server = await startTricklingBodyServer(75);
  const client = new LocalLlmClient(
    createConfig({ localLlmUrl: server.url, localLlmTimeoutMs: timeoutMs }),
  );
  try {
    primeClient(client);
    const startedAt = Date.now();
    const result = await client.chatCompletion([
      { role: "user", content: "extract facts" },
    ]);
    const elapsedMs = Date.now() - startedAt;

    assert.equal(result, null);
    assert.ok(
      elapsedMs < 800,
      `response body must abort near the ${timeoutMs}ms request budget; elapsed ${elapsedMs}ms`,
    );
    const requestBody: unknown = JSON.parse(server.requestBodies[0] ?? "{}");
    assert.ok(requestBody && typeof requestBody === "object" && "stream" in requestBody);
    assert.equal(requestBody.stream, false);
  } finally {
    await dispatcherOf(client).close();
    await server.close();
  }
});

test("caller abort during body consumption remains cancellation for an arbitrary reason", async () => {
  const original = globalThis.fetch;
  const caller = new AbortController();
  let calls = 0;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    calls += 1;
    const signal = init?.signal;
    assert.ok(signal);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    });
    queueMicrotask(() => caller.abort(new Error("caller cancelled")));
    return new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const client = new LocalLlmClient(createConfig({ localLlmRetry5xxCount: 2 }));
  try {
    primeClient(client);
    const result = await client.chatCompletion(
      [{ role: "user", content: "extract facts" }],
      { signal: caller.signal },
    );
    assert.equal(result, null);
    assert.equal(calls, 1);
    assert.equal(clientIsAvailable(client), true);
  } finally {
    globalThis.fetch = original;
    await dispatcherOf(client).close();
  }
});

test("a timed-out 400 body is accounted once and enters cooldown", async () => {
  const server = await startTricklingBodyServer(75, 400);
  const client = new LocalLlmClient(
    createConfig({
      localLlmUrl: server.url,
      localLlmTimeoutMs: 250,
      localLlmRetry5xxCount: 2,
      localLlm400TripThreshold: 1,
    }),
  );
  try {
    primeClient(client);
    assert.equal(
      await client.chatCompletion([{ role: "user", content: "extract facts" }]),
      null,
    );
    assert.equal(server.requestBodies.length, 1);
    assert.equal(
      await client.chatCompletion([{ role: "user", content: "extract facts again" }]),
      null,
    );
    assert.equal(server.requestBodies.length, 1, "cooldown must stop a second request");
  } finally {
    await dispatcherOf(client).close();
    await server.close();
  }
});

test("a truncated 503 body retains the configured retry", async () => {
  const original = globalThis.fetch;
  const encoder = new TextEncoder();
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"error":'));
          controller.error(new TypeError("terminated"));
        },
      });
      return new Response(body, {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "retry succeeded" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const client = new LocalLlmClient(
    createConfig({ localLlmRetry5xxCount: 1, localLlmRetryBackoffMs: 1 }),
  );
  try {
    primeClient(client);
    const result = await client.chatCompletion([
      { role: "user", content: "extract facts" },
    ]);
    assert.equal(result?.content, "retry succeeded");
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
    await dispatcherOf(client).close();
  }
});

test("a process-wide custom dispatcher is left in place", async () => {
  // A deployment may reach the local endpoint only through a ProxyAgent (or
  // another custom connect/TLS/DNS transport) installed with
  // setGlobalDispatcher. When no standard proxy environment variable names
  // that route, the transport cannot mirror it: swapping in our own pool
  // would bypass it and break the request outright, so the global
  // dispatcher must stand down untouched.
  const original = getGlobalDispatcher();
  const proxy = new ProxyAgent("http://127.0.0.1:9");
  const prior = {
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    https_proxy: process.env.https_proxy,
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    REMNIC_LOCAL_LLM_DIRECT: process.env.REMNIC_LOCAL_LLM_DIRECT,
  };
  try {
    for (const key of Object.keys(prior)) delete process.env[key];
    setGlobalDispatcher(proxy);
    const transport = new ChatTransport();
    assert.equal(
      transport.dispatcherFor(900_000),
      undefined,
      "no named proxy environment: the transport cannot mirror the custom dispatcher",
    );
    assert.equal(
      getGlobalDispatcher(),
      proxy,
      "must not displace a non-Agent global dispatcher it cannot mirror",
    );
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value !== undefined) process.env[key] = value;
      else delete process.env[key];
    }
    setGlobalDispatcher(original);
    await proxy.close();
  }
});

test("an explicit opt-in widens the pool even when a custom global dispatcher is installed", async () => {
  // Some hosts install a process-wide dispatcher (for example an agent runtime's
  // managed proxy) that is unrelated to the LAN model server. There the 300s
  // header cap stood silently and every slow completion died with `fetch failed`
  // at 301s. REMNIC_LOCAL_LLM_DIRECT=1 declares that the local endpoint is
  // reached directly, so the transport uses its own pool. Without the flag the
  // previous behavior (leave the custom dispatcher alone) is unchanged.
  const original = getGlobalDispatcher();
  const proxy = new ProxyAgent("http://127.0.0.1:9");
  const prior = {
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    https_proxy: process.env.https_proxy,
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    REMNIC_LOCAL_LLM_DIRECT: process.env.REMNIC_LOCAL_LLM_DIRECT,
  };
  try {
    for (const key of Object.keys(prior)) delete process.env[key];
    setGlobalDispatcher(proxy);
    assert.equal(new ChatTransport().dispatcherFor(900_000), undefined, "no flag: custom dispatcher stays");

    process.env.REMNIC_LOCAL_LLM_DIRECT = "1";
    const transport = new ChatTransport();
    const agent = transport.dispatcherFor(900_000);
    assert.ok(agent instanceof Agent, "flag set: the widened pool must be used");
    assert.ok(!(agent instanceof ProxyAgent), "flag set: the proxy dispatcher must not be used");
    await agent.close();

    process.env.REMNIC_LOCAL_LLM_DIRECT = "0";
    assert.equal(new ChatTransport().dispatcherFor(900_000), undefined, "flag 0: custom dispatcher stays");
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value !== undefined) process.env[key] = value;
      else delete process.env[key];
    }
    setGlobalDispatcher(original);
    await proxy.close();
  }
});

test("a request the runtime rejects with UND_ERR_INVALID_ARG falls back to the bundled undici fetch", async () => {
  // Node 26 rejects a per-request dispatcher in global fetch's init with
  // UND_ERR_INVALID_ARG, wrapped in TypeError("fetch failed"). The transport
  // must retry through the bundled undici's fetch — which accepts the same
  // init — rather than dying on the widened-budget path.
  const server = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end('{"choices":[{"message":{"content":"the answer"}}]}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: listen(0, "127.0.0.1") above binds a TCP port, so address() is an AddressInfo, never a pipe string or null.
  const { port } = server.address() as AddressInfo;
  const original = globalThis.fetch;
  const globalCalls: string[] = [];
  try {
    const fakeFetch: typeof fetch = async (url) => {
      globalCalls.push(String(url));
      throw Object.assign(new TypeError("fetch failed"), { code: "UND_ERR_INVALID_ARG" });
    };
    globalThis.fetch = fakeFetch;
    const transport = new ChatTransport();
    const response = await transport.post({
      url: `http://127.0.0.1:${port}/v1/chat/completions`,
      budgetMs: 60_000,
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, 200, "the undici fallback must serve the request");
    assert.ok(globalCalls.length >= 1, "the global fetch was attempted first");
  } finally {
    globalThis.fetch = original;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("isInvalidDispatcherArg finds the code on the error and down its cause chain", () => {
  const direct = Object.assign(new TypeError("fetch failed"), { code: "UND_ERR_INVALID_ARG" });
  assert.equal(isInvalidDispatcherArg(direct), true);
  const wrapped = new TypeError("fetch failed", { cause: direct });
  assert.equal(isInvalidDispatcherArg(wrapped), true);
  const plain = Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED" });
  assert.equal(isInvalidDispatcherArg(plain), false);
});

test("REMNIC_LOCAL_LLM_DIRECT=1 also sends availability probes around a global proxy dispatcher", async () => {
  // A host whose global dispatcher cannot reach the LAN model server would fail
  // checkAvailability() before any chat request runs, so direct mode must cover
  // the probe as well as ChatTransport.post.
  const server = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end('{"data":[]}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: listen(0, "127.0.0.1") above binds a TCP port, so address() is an AddressInfo, never a pipe string or null.
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/v1/models`;
  const original = getGlobalDispatcher();
  const priorFlag = process.env.REMNIC_LOCAL_LLM_DIRECT;
  try {
    setGlobalDispatcher(new ProxyAgent("http://127.0.0.1:9"));
    delete process.env.REMNIC_LOCAL_LLM_DIRECT;
    const viaProxy = await probeFetch(url, { timeoutMs: 2_000, headers: {} });
    assert.equal(viaProxy.ok, false, "no flag: the probe goes through the (unreachable) proxy");

    process.env.REMNIC_LOCAL_LLM_DIRECT = "1";
    const direct = await probeFetch(url, { timeoutMs: 2_000, headers: {} });
    assert.equal(direct.ok, true, "flag set: the probe reaches the endpoint directly");
  } finally {
    if (priorFlag === undefined) delete process.env.REMNIC_LOCAL_LLM_DIRECT;
    else process.env.REMNIC_LOCAL_LLM_DIRECT = priorFlag;
    setGlobalDispatcher(original);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// A 500 waits localLlmRetryBackoffMs. A 503 takes the rate-limit wait, which is
// random and can be 0: Retry-After sets its minimum (#3961). The mocked clock
// stands still, so only the abort can end either wait.
for (const status of [500, 503]) {
  test(`aborting during a retry backoff stops the local request lane (${status})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const original = globalThis.fetch;
    const abortController = new AbortController();
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response("temporary failure", { status, headers: { "retry-after": "5" } });
    };
    const abortOnRetry = (message: string): void => {
      // The client logs the retry just before it waits. setImmediate runs once the wait has begun.
      if (/retrying \(attempt|backing off/.test(message)) {
        setImmediate(() => abortController.abort(new Error("deadline")));
      }
    };
    initLogger({ info() {}, warn: abortOnRetry, error() {} });
    resetLocalLlmRateLimitStateForTests();

    try {
      const client = new LocalLlmClient(
        // The budget must exceed the wait: a longer wait is skipped at once, without an abort.
        createConfig({ localLlmTimeoutMs: 30_000, localLlmRetry5xxCount: 2, localLlmRetryBackoffMs: 5_000 }),
      );
      primeClient(client);
      const result = await client.chatCompletion(
        [{ role: "user", content: "extract facts" }],
        { signal: abortController.signal },
      );
      assert.equal(result, null);
      assert.equal(calls, 1);
      assert.equal(abortController.signal.aborted, true, "the abort must end the wait");
    } finally {
      globalThis.fetch = original;
      resetLogger();
      resetLocalLlmRateLimitStateForTests();
    }
  });
}

test("availability probes stop after the caller aborts", async () => {
  const abortController = new AbortController();
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests += 1;
    if (requests === 1) abortController.abort();
    res.writeHead(503, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const client = new LocalLlmClient(
      createConfig({ localLlmUrl: `http://127.0.0.1:${port}/v1` }),
    );
    assert.equal(await client.checkAvailability(abortController.signal), false);
    assert.equal(requests, 1, "an aborted availability check must not start later probes");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("sensitive local requests do not log provider error bodies", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  const privateMarker = "private-local-support-note-must-not-log";
  const privateStatusText = "private-provider-status-must-not-log";
  const lines: string[] = [];
  initLogger(
    {
      info: (message) => lines.push(message),
      warn: (message) => lines.push(message),
      error: (message) => lines.push(message),
      debug: (message) => lines.push(message),
    },
    true,
    { timestamps: false },
  );
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: privateMarker } }), {
      status: 400,
      statusText: privateStatusText,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const client = new LocalLlmClient(createConfig());

  try {
    primeClient(client);
    assert.equal(
      await client.chatCompletion(
        [{ role: "user", content: privateMarker }],
        { redactProviderErrors: true },
      ),
      null,
    );
    assert.equal(lines.join("\n").includes(privateMarker), false);
    assert.equal(lines.join("\n").includes(privateStatusText), false);
  } finally {
    globalThis.fetch = original;
    resetLogger();
    await dispatcherOf(client).close();
  }
});

test("failureDiag preserves a 429 rate-limit failure cause (issue #2891)", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const client = new LocalLlmClient(createConfig());

  try {
    primeClient(client);
    const failureDiag: { lastError?: unknown } = {};
    assert.equal(
      await client.chatCompletion(
        [{ role: "user", content: "test" }],
        { redactProviderErrors: true, failureDiag },
      ),
      null,
    );
    const lastError = failureDiag.lastError;
    assert.ok(lastError instanceof Error, "expected the terminal provider error to survive the request");
    assert.equal("status" in lastError ? lastError.status : undefined, 429);
    assert.equal(classifyAnalysisProviderError(lastError), "rate_limited");
  } finally {
    globalThis.fetch = original;
    await dispatcherOf(client).close();
  }
});

test("the proxyline dispatcher is chained with the widened budgets when the proxy environment names it", async () => {
  // Issue #2148 root cause: an agent runtime's managed proxy dispatcher
  // ("proxyline") kept undici's 300s headersTimeout, so extraction
  // calls over five minutes died. When the standard egress-proxy variables
  // name the route, dispatcherFor chains a ProxyAgent over the SAME proxy
  // with the route's budgets instead of leaving the cap in place.
  const original = getGlobalDispatcher();
  const proxy = new ProxyAgent("http://127.0.0.1:9");
  const prior = {
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    https_proxy: process.env.https_proxy,
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    REMNIC_LOCAL_LLM_DIRECT: process.env.REMNIC_LOCAL_LLM_DIRECT,
  };
  try {
    setGlobalDispatcher(proxy);
    delete process.env.https_proxy;
    delete process.env.HTTP_PROXY;
    delete process.env.http_proxy;
    delete process.env.REMNIC_LOCAL_LLM_DIRECT;
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    const transport = new ChatTransport();
    const chained = transport.dispatcherFor(900_000);
    assert.ok(
      chained instanceof EnvHttpProxyAgent,
      "a named proxy environment must produce a chained EnvHttpProxyAgent, not undefined",
    );
    const again = transport.dispatcherFor(900_000);
    assert.equal(again, chained, "the chained proxy pool is cached per proxy+budget");
    await chained.close();
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value !== undefined) process.env[key] = value;
      else delete process.env[key];
    }
    setGlobalDispatcher(original);
    await proxy.close();
  }
});

test("NO_PROXY on the request URL keeps the installed custom dispatcher instead of replacing it", async () => {
  // A host may install a global dispatcher whose custom DNS or connect logic
  // the local endpoint needs (for example model.internal resolves only
  // through it). With NO_PROXY covering that host, the environment routes
  // the request direct — but a fresh direct pool cannot reproduce the
  // custom transport, so dispatcherFor must leave the installed dispatcher
  // in place rather than swapping in the chained EnvHttpProxyAgent either.
  const original = getGlobalDispatcher();
  const proxy = new ProxyAgent("http://127.0.0.1:9");
  const prior = {
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    https_proxy: process.env.https_proxy,
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
    REMNIC_LOCAL_LLM_DIRECT: process.env.REMNIC_LOCAL_LLM_DIRECT,
  };
  try {
    setGlobalDispatcher(proxy);
    delete process.env.https_proxy;
    delete process.env.HTTP_PROXY;
    delete process.env.http_proxy;
    delete process.env.no_proxy;
    delete process.env.REMNIC_LOCAL_LLM_DIRECT;
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    process.env.NO_PROXY = "model.internal:80,.lan.example";

    const transport = new ChatTransport();
    const exempt = transport.dispatcherFor(900_000, "http://model.internal/v1/chat/completions");
    assert.equal(exempt, undefined, "host:80 match: no substitute dispatcher");
    assert.equal(getGlobalDispatcher(), proxy, "the installed custom dispatcher stands");

    const suffix = transport.dispatcherFor(900_000, "https://chat.lan.example/v1/chat/completions");
    assert.equal(suffix, undefined, "leading-dot suffix match exempts the URL too");

    const portMiss = transport.dispatcherFor(900_000, "https://model.internal/v1/chat/completions");
    assert.ok(portMiss instanceof EnvHttpProxyAgent, "a non-matching port is not exempt");
    await portMiss.close();

    process.env.NO_PROXY = "other.example";
    const covered = transport.dispatcherFor(900_000, "http://model.internal/v1/chat/completions");
    assert.ok(covered instanceof EnvHttpProxyAgent, "a URL outside NO_PROXY still chains the proxy agent");
    await covered.close();
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value !== undefined) process.env[key] = value;
      else delete process.env[key];
    }
    setGlobalDispatcher(original);
    await proxy.close();
  }
});

test("an empty lowercase proxy variable cannot hide a set uppercase one", async () => {
  // undici's raw env read is `process.env.https_proxy ?? process.env.HTTPS_PROXY`
  // — an empty lowercase string is not undefined, so it would shadow the URI.
  // The resolved environment skips empty values; the gate and the
  // EnvHttpProxyAgent overrides must agree on the uppercase URI.
  const prior = {
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    https_proxy: process.env.https_proxy,
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  };
  try {
    for (const key of Object.keys(prior)) delete process.env[key];
    process.env.HTTPS_PROXY = "http://upper.example:3128";
    process.env.https_proxy = "";
    assert.equal(resolveProxyEnv().httpsProxy, "http://upper.example:3128");

    const original = getGlobalDispatcher();
    const proxy = new ProxyAgent("http://127.0.0.1:9");
    try {
      setGlobalDispatcher(proxy);
      const transport = new ChatTransport();
      const chained = transport.dispatcherFor(900_000);
      assert.ok(
        chained instanceof EnvHttpProxyAgent,
        "the empty lowercase value must not suppress the chained agent",
      );
      await chained.close();
    } finally {
      setGlobalDispatcher(original);
      await proxy.close();
    }
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value !== undefined) process.env[key] = value;
      else delete process.env[key];
    }
  }
});

test("the extraction route floors the dispatcher budget at fifteen minutes and leaves the abort budget to the operator", () => {
  // The floor widens ONLY the transport's inactivity
  // budgets (a proxyline host's 300s dispatcher cap must not dead-letter a
  // longer configured budget); the operator's localLlmTimeoutMs still bounds
  // the call through the abort signal (the drain engine's contract).
  const floored = routeBudgets("extraction", 300, undefined);
  assert.equal(floored.effectiveTimeoutMs, 300, "the abort budget stays the operator's");
  assert.equal(floored.transportBudgetMs, EXTRACTION_MIN_TRANSPORT_BUDGET_MS, "the dispatcher budget carries the floor");
  const explicit = routeBudgets("extraction", 600_000, 30_000);
  assert.equal(explicit.effectiveTimeoutMs, 30_000, "an explicit operator timeout stays clamped by the ceiling");
  assert.equal(explicit.transportBudgetMs, EXTRACTION_MIN_TRANSPORT_BUDGET_MS);
  const other = routeBudgets("chat", 300, undefined);
  assert.equal(other.effectiveTimeoutMs, 300);
  assert.equal(other.transportBudgetMs, 300, "other routes keep the generic ceiling");
});

test("the extraction transport floor is fifteen minutes, well past undici's 300s default", () => {
  // The issue-#2148 failure died at undici's 300s default and at the 300s-class
  // generic budgets; the floor must clear 301s with room to spare.
  assert.equal(EXTRACTION_MIN_TRANSPORT_BUDGET_MS, 900_000);
  assert.ok(EXTRACTION_MIN_TRANSPORT_BUDGET_MS >= 301_000);
});

test("a local parameter-refusing 400 tags lastError so classification parks the window as auth_config (#3757)", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  // SAFETY: the stub satisfies the only fetch call this client makes.
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ error: { message: "Unsupported parameter: 'temperature' is not supported with this model." } }),
      { status: 400, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  // Unique endpoint: the rate-limit backoff state is process-wide and keyed by
  // URL, so earlier tests' 429s must not short-circuit this request.
  const client = new LocalLlmClient(createConfig({ localLlmUrl: "http://127.0.0.1:43701" }));
  try {
    primeClient(client);
    const options: LocalLlmChatCompletionOptions = { failureDiag: {} };
    assert.equal(
      await client.chatCompletion([{ role: "user", content: "test" }], options),
      null,
    );
    const lastError = options.failureDiag?.lastError;
    assert.ok(lastError instanceof Error, "expected the terminal provider error to survive the request");
    assert.equal("status" in lastError ? lastError.status : undefined, 400, "the request reached the endpoint and was refused");
    // The sanitized code survives the producer's diagnostic (no provider text),
    // so the extraction-layer classification parks the window for a config fix
    // instead of dead-lettering valid turns at the permanent-attempt cap.
    assert.equal("code" in lastError ? lastError.code : undefined, "unsupported_parameter");
    assert.equal(
      classifyLocalLlmRejected(new LocalLlmRejectedError(400, undefined, isParameterConfigRejection(lastError))),
      "auth_config",
    );
  } finally {
    globalThis.fetch = original;
    await dispatcherOf(client).close();
  }
});

test("a local content-refusing 400 carries no parameter tag and still dead-letters as provider_permanent (#3757)", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  // SAFETY: the stub satisfies the only fetch call this client makes.
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ error: { message: "Input content rejected: unexpected value in messages[0].content" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  // Unique endpoint: the rate-limit backoff state is process-wide and keyed by
  // URL, so earlier tests' 429s must not short-circuit this request.
  const client = new LocalLlmClient(createConfig({ localLlmUrl: "http://127.0.0.1:43702" }));
  try {
    primeClient(client);
    const options: LocalLlmChatCompletionOptions = { failureDiag: {} };
    assert.equal(
      await client.chatCompletion([{ role: "user", content: "test" }], options),
      null,
    );
    const lastError = options.failureDiag?.lastError;
    assert.ok(lastError instanceof Error, "expected the terminal provider error to survive the request");
    assert.equal("status" in lastError ? lastError.status : undefined, 400, "the request reached the endpoint and was refused");
    // `unexpected value` names the payload, not a request parameter — the bare
    // phrase must not reclassify an input refusal as a setup problem.
    assert.equal("code" in lastError ? lastError.code : undefined, undefined);
    assert.equal(isParameterConfigRejection(lastError), false);
    assert.equal(
      classifyLocalLlmRejected(new LocalLlmRejectedError(400, undefined, isParameterConfigRejection(lastError))),
      "provider_permanent",
    );
  } finally {
    globalThis.fetch = original;
    await dispatcherOf(client).close();
  }
});

test("a local 400 carrying a provider error code tags lastError so classification parks the window as auth_config (#3757)", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  // SAFETY: the stub satisfies the only fetch call this client makes.
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ error: { code: "unsupported_value", message: "the request could not be processed" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  // Unique endpoint: the rate-limit backoff state is process-wide and keyed by
  // URL, so earlier tests' 429s must not short-circuit this request.
  const client = new LocalLlmClient(createConfig({ localLlmUrl: "http://127.0.0.1:43703" }));
  try {
    primeClient(client);
    const options: LocalLlmChatCompletionOptions = { failureDiag: {} };
    assert.equal(
      await client.chatCompletion([{ role: "user", content: "test" }], options),
      null,
    );
    const lastError = options.failureDiag?.lastError;
    assert.ok(lastError instanceof Error, "expected the terminal provider error to survive the request");
    assert.equal("status" in lastError ? lastError.status : undefined, 400, "the request reached the endpoint and was refused");
    // The provider's machine-readable `code` field is parsed alongside the
    // message — `unsupported_value` names the request setup, not the payload.
    assert.equal("code" in lastError ? lastError.code : undefined, "unsupported_parameter");
    assert.equal(
      classifyLocalLlmRejected(new LocalLlmRejectedError(400, undefined, isParameterConfigRejection(lastError))),
      "auth_config",
    );
  } finally {
    globalThis.fetch = original;
    await dispatcherOf(client).close();
  }
});

test("a retried transient 5xx keeps evidence when a later 413 refusal returns null (#3757)", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  let calls = 0;
  // SAFETY: the stub satisfies the only fetch calls this client makes.
  globalThis.fetch = (async () => {
    calls += 1;
    return calls === 1
      ? new Response("backend unavailable", { status: 500 })
      : new Response(JSON.stringify({ error: { message: "request too large" } }), {
          status: 413,
          headers: { "content-type": "application/json" },
        });
  }) as typeof fetch;
  const client = new LocalLlmClient(
    createConfig({ localLlmUrl: "http://127.0.0.1:43704", localLlmRetry5xxCount: 1, localLlmRetryBackoffMs: 1 }),
  );
  try {
    primeClient(client);
    const options: LocalLlmChatCompletionOptions = { failureDiag: {} };
    assert.equal(
      await client.chatCompletion([{ role: "user", content: "test" }], options),
      null,
    );
    assert.equal(calls, 2, "the retried 5xx must reach the endpoint before the refusal");
    const lastError = options.failureDiag?.lastError;
    assert.ok(lastError instanceof Error, "expected the terminal provider error to survive the request");
    assert.equal("status" in lastError ? lastError.status : undefined, 413);
    // The retried 500 must survive on the diagnostic — the terminal 413 alone
    // would read as a lone refusal and dead-letter the window at the cap.
    assert.equal(options.failureDiag?.sawTransientAttempt, true);
    assert.equal(
      classifyLocalLlmRejected(new LocalLlmRejectedError(413, undefined, false, options.failureDiag?.sawTransientAttempt)),
      "provider_retryable",
    );
    // A lone 413 with no transient sibling stays permanent.
    assert.equal(classifyLocalLlmRejected(new LocalLlmRejectedError(413, undefined, false, undefined)), "provider_permanent");
  } finally {
    globalThis.fetch = original;
    await dispatcherOf(client).close();
  }
});
