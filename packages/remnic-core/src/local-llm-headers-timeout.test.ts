import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import {
  Agent,
  ProxyAgent,
  fetch as undiciFetch,
  getGlobalDispatcher,
  setGlobalDispatcher,
  type RequestInit as UndiciRequestInit,
} from "undici";

import { LocalLlmClient } from "./local-llm.js";
import { probeFetch, type LocalLlmChatCompletionOptions } from "./local-llm-helpers.js";
import { classifyAnalysisProviderError } from "./activity/timeline/analysis-provider.js";
import { ChatTransport, EXTRACTION_MIN_TRANSPORT_BUDGET_MS } from "./local-llm-transport.js";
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
  assert.ok(
    dispatcher instanceof Agent,
    "expected a widened pool under the default global dispatcher",
  );
  return dispatcher;
}

/**
 * Test seam replacing the old globalThis.fetch stubs: the transport's fetch
 * is now undici's own (so `init.dispatcher` is honored on every Node), and
 * the client accepts the transport, so each stub becomes an injected handler
 * over the same wire shape.
 */
function clientWithSpyFetch(
  config: PluginConfig,
  handler: (url: string, init: UndiciRequestInit) => Promise<Response>,
): LocalLlmClient {
  // SAFETY: the handler matches undiciFetch's parameter shape; the alias only
  // restores the function type TS widened across the closure boundary.
  const fetchImpl = (async (url: string | URL | globalThis.Request, init?: UndiciRequestInit) =>
    handler(String(url), init ?? {})) as typeof undiciFetch;
  const transport = new ChatTransport({ fetchImpl });
  return new LocalLlmClient(config, undefined, undefined, transport);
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

test("chat completion passes an undici dispatcher to its fetch", async () => {
  let seenDispatcher: unknown;
  const client = clientWithSpyFetch(createConfig(), async (_url, init) => {
    seenDispatcher = init.dispatcher;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });

  try {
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
    await dispatcherOf(client).close();
  }
});

/** finish_reason must land on the failureDiag object the caller handed in, not only on the return value — the extraction diagnostic reads it there after a null or unusable reply. */
test("failureDiag carries the completion's finish_reason (issue #3387)", { concurrency: false }, async () => {
  const client = clientWithSpyFetch(createConfig(), async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: "partial" }, finish_reason: "length" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));

  try {
    primeClient(client);
    const options: LocalLlmChatCompletionOptions = { failureDiag: {} };
    const result = await client.chatCompletion([{ role: "user", content: "test" }], options);
    assert.equal(result?.content, "partial");
    assert.equal(options.failureDiag?.finishReason, "length");
  } finally {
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
  const caller = new AbortController();
  let calls = 0;
  const client = clientWithSpyFetch(createConfig({ localLlmRetry5xxCount: 2 }), async (_url, init) => {
    calls += 1;
    const signal = init.signal;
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
  });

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
  const encoder = new TextEncoder();
  let calls = 0;
  const client = clientWithSpyFetch(
    createConfig({ localLlmRetry5xxCount: 1, localLlmRetryBackoffMs: 1 }),
    async () => {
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
    },
  );
  try {
    primeClient(client);
    const result = await client.chatCompletion([
      { role: "user", content: "extract facts" },
    ]);
    assert.equal(result?.content, "retry succeeded");
    assert.equal(calls, 2);
  } finally {
    await dispatcherOf(client).close();
  }
});

test("a process-wide custom dispatcher with no proxy environment is left in place", async () => {
  // A deployment may reach the local endpoint only through a ProxyAgent (or
  // another custom connect/TLS/DNS transport) installed with
  // setGlobalDispatcher, where no standard proxy environment variable names
  // the route. Swapping in our own pool would bypass it and break the
  // request outright, so the widened pool must stand down (and log once).
  const original = getGlobalDispatcher();
  const proxy = new ProxyAgent("http://127.0.0.1:9");
  const priorHttps = process.env.HTTPS_PROXY;
  const priorNoProxyHttps = process.env.https_proxy;
  const priorHttp = process.env.HTTP_PROXY;
  const priorNoProxyHttp = process.env.http_proxy;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
  try {
    setGlobalDispatcher(proxy);
    const transport = new ChatTransport();
    assert.equal(
      transport.dispatcherFor(900_000),
      undefined,
      "must not displace a non-Agent global dispatcher it cannot mirror",
    );
  } finally {
    if (priorHttps !== undefined) process.env.HTTPS_PROXY = priorHttps;
    if (priorNoProxyHttps !== undefined) process.env.https_proxy = priorNoProxyHttps;
    if (priorHttp !== undefined) process.env.HTTP_PROXY = priorHttp;
    if (priorNoProxyHttp !== undefined) process.env.http_proxy = priorNoProxyHttp;
    setGlobalDispatcher(original);
    await proxy.close();
  }

  // ...and the widened pool returns once the default transport is back.
  const restored = new ChatTransport().dispatcherFor(900_000);
  assert.ok(restored);
  await restored.close();
});

test("the proxyline dispatcher is chained with the widened budgets when the proxy environment names it", async () => {
  // wB1 root cause (2026-11-30): an agent runtime's managed proxy dispatcher
  // ("proxyline") kept undici's 300s headersTimeout, so Spark extraction
  // calls over five minutes died. When the standard egress-proxy variables
  // name the route, the transport chains a ProxyAgent over the SAME proxy
  // with the route's budgets - the proxy stays in the path and the budgets
  // take effect.
  const original = getGlobalDispatcher();
  const proxy = new ProxyAgent("http://127.0.0.1:9");
  const priorHttps = process.env.HTTPS_PROXY;
  try {
    setGlobalDispatcher(proxy);
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    const transport = new ChatTransport();
    const chained = transport.dispatcherFor(900_000);
    assert.ok(
      chained instanceof ProxyAgent,
      "a named proxy environment must produce a chained ProxyAgent, not undefined",
    );
    const again = transport.dispatcherFor(900_000);
    assert.equal(again, chained, "the chained proxy pool is cached per proxy+budget");
    await chained.close();
  } finally {
    if (priorHttps !== undefined) process.env.HTTPS_PROXY = priorHttps;
    else delete process.env.HTTPS_PROXY;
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
  const priorFlag = process.env.REMNIC_LOCAL_LLM_DIRECT;
  try {
    setGlobalDispatcher(proxy);
    delete process.env.REMNIC_LOCAL_LLM_DIRECT;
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
    if (priorFlag === undefined) delete process.env.REMNIC_LOCAL_LLM_DIRECT;
    else process.env.REMNIC_LOCAL_LLM_DIRECT = priorFlag;
    setGlobalDispatcher(original);
    await proxy.close();
  }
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

test("aborting during a retry backoff stops the local request lane", async () => {
  const abortController = new AbortController();
  let calls = 0;
  const client = clientWithSpyFetch(
    createConfig({ localLlmRetry5xxCount: 2, localLlmRetryBackoffMs: 5_000 }),
    async () => {
      calls += 1;
      setTimeout(() => abortController.abort(new Error("deadline")), 10);
      return new Response("temporary failure", { status: 503 });
    },
  );

  try {
    primeClient(client);
    const result = await client.chatCompletion(
      [{ role: "user", content: "extract facts" }],
      { signal: abortController.signal },
    );
    assert.equal(result, null);
    assert.equal(calls, 1);
  } finally {
    await dispatcherOf(client).close();
  }
});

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
  const client = clientWithSpyFetch(createConfig(), async () =>
    new Response(JSON.stringify({ error: { message: privateMarker } }), {
      status: 400,
      statusText: privateStatusText,
      headers: { "content-type": "application/json" },
    }));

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
    resetLogger();
    await dispatcherOf(client).close();
  }
});

test("failureDiag preserves a 429 rate-limit failure cause (issue #2891)", { concurrency: false }, async () => {
  const client = clientWithSpyFetch(createConfig(), async () =>
    new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    }));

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
    await dispatcherOf(client).close();
  }
});

test("the extraction route floors its transport and abort budgets at nine minutes", async () => {
  // Integration note (same as above): the behavior under test is undici's
  // wall-clock headersTimeout and the route's abort timer, which fake timers
  // cannot drive. The delay is scaled down from production's "301s+ dies":
  // localLlmTimeoutMs is 300ms, the response head lands at 2.5s — past the
  // generic budget, inside the extraction floor's nine minutes.
  const server = await startSlowHeaderServer(2_500);
  try {
    const config = createConfig({ localLlmUrl: server.url, localLlmTimeoutMs: 300 });

    const generic = new LocalLlmClient(config);
    primeClient(generic);
    const genericStartedAt = Date.now();
    assert.equal(
      await generic.chatCompletion([{ role: "user", content: "extract facts" }]),
      null,
      "without the extraction operation the 300ms route budget still applies",
    );
    const genericElapsed = Date.now() - genericStartedAt;
    assert.ok(
      genericElapsed < 2_000,
      `the non-extraction route must abort near its 300ms budget; elapsed ${genericElapsed}ms`,
    );
    await dispatcherOf(generic).close();

    const extraction = new LocalLlmClient(config);
    primeClient(extraction);
    const extractionStartedAt = Date.now();
    const result = await extraction.chatCompletion(
      [{ role: "user", content: "extract facts" }],
      { operation: "extraction" },
    );
    assert.equal(result?.content, "slow but complete", "the extraction floor lets the slow completion finish");
    const extractionElapsed = Date.now() - extractionStartedAt;
    assert.ok(
      extractionElapsed >= 2_500,
      `the extraction call must survive past the generic budget; elapsed ${extractionElapsed}ms`,
    );
    await dispatcherOf(extraction).close();
  } finally {
    await server.close();
  }
});

test("the extraction transport floor is nine minutes, well past undici's 300s default", () => {
  // The wB1 root cause died at undici's 300s default and at the 300s-class
  // generic budgets; the floor must clear 301s with room to spare.
  assert.equal(EXTRACTION_MIN_TRANSPORT_BUDGET_MS, 900_000);
  assert.ok(EXTRACTION_MIN_TRANSPORT_BUDGET_MS >= 301_000);
});
