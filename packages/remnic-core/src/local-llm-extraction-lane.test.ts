import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
import {
  ExtractionLaneRoute,
  type ExtractionLaneClientConfig,
  extractionModelFor,
  isExtractionLaneOperation,
  resolveExtractionLaneClientConfig,
} from "./local-llm-extraction-lane.js";
import { formatLocalLlmPoolKey } from "./local-llm-helpers.js";
import type { LocalLlmChatCompletionOptions } from "./local-llm-helpers.js";
import {
  endpointBackoffRemainingMs,
  getLocalLlmConcurrencyLimiter,
  resetLocalLlmRateLimitStateForTests,
} from "./local-llm-rate-limit.js";
import { LocalLlmClient } from "./local-llm.js";
import type { PluginConfig } from "./types.js";

/**
 * Dedicated extraction lane. The deployment shape these pin: memory
 * extraction shares a model server with other local LLM work; one long or
 * oversized request (about 193K prompt tokens was observed) or a saturated
 * route on that side used to hold extraction back or hand it the same
 * rate-limit answer. Every client test runs the real `LocalLlmClient` against
 * a fake wire. Nothing waits on or asserts wall-clock time: a held request
 * stays held until the test releases it, and "still waiting" is read from the
 * limiter's own queue.
 */

const SHARED_MODEL = "shared-model";
const LANE_MODEL = "extraction-lane-model";
/** About 193K tokens of prompt at four characters per token. */
const OVERSIZED_PROMPT = "x".repeat(193_000 * 4);

interface LaneTestOverrides {
  localLlmUrl: string;
  localLlmMaxConcurrency?: number;
  localLlm400TripThreshold?: number;
  localLlm400CooldownMs?: number;
  localLlmExtractionLaneEnabled?: boolean;
  localLlmExtractionUrl?: string;
  localLlmExtractionModel?: string;
  localLlmExtractionMaxConcurrency?: number;
}

function createConfig(overrides: LaneTestOverrides): PluginConfig {
  return parseConfig({
    memoryDir: "/tmp/remnic-extraction-lane-test",
    localLlmEnabled: true,
    localLlmModel: SHARED_MODEL,
    localLlmTimeoutMs: 30_000,
    localLlmRetry5xxCount: 0,
    localLlmRetryBackoffMs: 1,
    localLlmAuthHeader: false,
    localLlmRateLimitRetryCount: 2,
    localLlmRateLimitBackoffBaseMs: 1,
    localLlmRateLimitBackoffMaxMs: 20,
    localLlmMaxConcurrency: 4,
    ...overrides,
  });
}

interface ChatCall {
  port: string;
  model: string;
  operation: string;
  promptChars: number;
  signal: AbortSignal | undefined;
}

function ok(content = "ok"): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function status(code: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { message: "No deployments available for selected model." } }), {
    status: code,
    headers: { "content-type": "application/json", ...headers },
  });
}

function modelsResponse(): Response {
  const data = [SHARED_MODEL, LANE_MODEL].map((id) => ({ id, object: "model" }));
  return new Response(JSON.stringify({ object: "list", data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Route chat completions to `chat`; answer availability probes with a model list. */
async function withWire(chat: (call: ChatCall) => Promise<Response>, fn: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/chat/completions")) return modelsResponse();
    // SAFETY: the client always sends a JSON string body with a model and messages.
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> };
    return chat({
      port: new URL(url).port,
      model: body.model,
      operation: new Headers(init?.headers).get("X-Remnic-Operation") ?? "",
      promptChars: body.messages.reduce((sum, message) => sum + message.content.length, 0),
      signal: init?.signal ?? undefined,
    });
  };
  resetLocalLlmRateLimitStateForTests();
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
    resetLocalLlmRateLimitStateForTests();
  }
}

/**
 * Yields event-loop turns until `predicate` holds. Bounded by turns, not by
 * time, so a loaded machine cannot fail it and a broken lane cannot hang it.
 */
async function eventually(predicate: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 200_000; turn += 1) {
    if (predicate()) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
  throw new Error(`never happened: ${what}`);
}

const user = (content: string): Array<{ role: string; content: string }> => [{ role: "user", content }];
const extraction: LocalLlmChatCompletionOptions = { operation: "extraction", priority: "background" };
const summary: LocalLlmChatCompletionOptions = { operation: "lcm-summarize", priority: "background" };

function failureStatus(diag: LocalLlmChatCompletionOptions["failureDiag"]): number | undefined {
  const err = diag?.lastError;
  return err instanceof Error && "status" in err && Number.isInteger(err.status) ? Number(err.status) : undefined;
}

// ---- lane resolution -------------------------------------------------------

test("only the extraction operation belongs to the lane", () => {
  assert.equal(isExtractionLaneOperation("extraction"), true);
  for (const operation of ["extraction-judge", "extraction-faithfulness", "proactive_extraction", "lcm-summarize", "", undefined]) {
    assert.equal(isExtractionLaneOperation(operation), false, String(operation));
  }
});

test("no lane config exists while the lane is off, even with a lane URL and model set", () => {
  const config = createConfig({
    localLlmUrl: "http://127.0.0.1:4100",
    localLlmExtractionUrl: "http://127.0.0.1:4199",
    localLlmExtractionModel: LANE_MODEL,
  });
  assert.equal(resolveExtractionLaneClientConfig(config), null);
  assert.equal(extractionModelFor(config), SHARED_MODEL);
});

test("the lane config takes the dedicated route and the lane's own concurrency cap", () => {
  const config = createConfig({
    localLlmUrl: "http://127.0.0.1:4100",
    localLlmExtractionLaneEnabled: true,
    localLlmExtractionUrl: "http://127.0.0.1:4199",
    localLlmExtractionModel: LANE_MODEL,
    localLlmExtractionMaxConcurrency: 3,
  });
  const lane = resolveExtractionLaneClientConfig(config);
  assert.ok(lane);
  assert.equal(lane.localLlmUrl, "http://127.0.0.1:4199");
  assert.equal(lane.localLlmModel, LANE_MODEL);
  assert.equal(lane.localLlmMaxConcurrency, 3);
  assert.equal(lane.localLlmLane, "extraction");
  assert.equal(extractionModelFor(config), LANE_MODEL);
  // The caller's config is untouched, and a lane config never nests another lane.
  assert.equal(config.localLlmUrl, "http://127.0.0.1:4100");
  assert.equal(config.localLlmMaxConcurrency, 4);
  assert.equal(resolveExtractionLaneClientConfig(lane), null);
});

test("a lane without its own route inherits the shared URL and model", () => {
  const config = createConfig({ localLlmUrl: "http://127.0.0.1:4100", localLlmExtractionLaneEnabled: true });
  const lane = resolveExtractionLaneClientConfig(config);
  assert.ok(lane);
  assert.equal(lane.localLlmUrl, "http://127.0.0.1:4100");
  assert.equal(lane.localLlmModel, SHARED_MODEL);
  assert.equal(lane.localLlmMaxConcurrency, 2);
});

test("the route builds one lane client lazily and keeps the owner's thinking switch current", () => {
  const built: ExtractionLaneClientConfig[] = [];
  const route = new ExtractionLaneRoute((laneConfig) => {
    built.push(laneConfig);
    return { disableThinking: false };
  });
  const config = createConfig({ localLlmUrl: "http://127.0.0.1:4100", localLlmExtractionLaneEnabled: true });
  assert.equal(route.clientFor(config, "lcm-summarize", true), null);
  assert.equal(built.length, 0, "a non-extraction request must not build the lane client");
  const first = route.clientFor(config, "extraction", true);
  assert.ok(first);
  assert.equal(first.disableThinking, true);
  const second = route.clientFor(config, "extraction", false);
  assert.equal(second, first);
  assert.equal(first.disableThinking, false);
  assert.equal(built.length, 1);
  assert.equal(built[0].localLlmLane, "extraction");
  const off = createConfig({ localLlmUrl: "http://127.0.0.1:4100" });
  assert.equal(new ExtractionLaneRoute(() => ({ disableThinking: false })).clientFor(off, "extraction", false), null);
});

// ---- routing ----------------------------------------------------------------

test("extraction goes to the lane's URL and model; every other operation keeps the shared route", async () => {
  const calls: ChatCall[] = [];
  await withWire(
    async (call) => {
      calls.push(call);
      return ok();
    },
    async () => {
      const client = new LocalLlmClient(createConfig({
        localLlmUrl: "http://127.0.0.1:4101",
        localLlmExtractionLaneEnabled: true,
        localLlmExtractionUrl: "http://127.0.0.1:4102/v1",
        localLlmExtractionModel: LANE_MODEL,
      }));
      assert.equal((await client.chatCompletion(user("e"), extraction))?.content, "ok");
      assert.equal((await client.chatCompletion(user("s"), summary))?.content, "ok");
      assert.equal((await client.chatCompletion(user("j"), { operation: "extraction-judge" }))?.content, "ok");
      assert.equal((await client.chatCompletion(user("u")))?.content, "ok");
      assert.deepEqual(
        calls.map((call) => [call.operation, call.port, call.model]),
        [
          ["extraction", "4102", LANE_MODEL],
          ["lcm-summarize", "4101", SHARED_MODEL],
          ["extraction-judge", "4101", SHARED_MODEL],
          ["", "4101", SHARED_MODEL],
        ],
      );
    },
  );
});

test("with the lane off, extraction stays on the shared route", async () => {
  const calls: ChatCall[] = [];
  await withWire(
    async (call) => {
      calls.push(call);
      return ok();
    },
    async () => {
      const client = new LocalLlmClient(createConfig({
        localLlmUrl: "http://127.0.0.1:4103",
        localLlmExtractionUrl: "http://127.0.0.1:4104",
        localLlmExtractionModel: LANE_MODEL,
      }));
      assert.equal((await client.chatCompletion(user("e"), extraction))?.content, "ok");
      assert.deepEqual(calls.map((call) => [call.port, call.model]), [["4103", SHARED_MODEL]]);
    },
  );
});

test("shutdown aborts an extraction request in flight on the lane", async () => {
  const stop = new AbortController();
  const calls: ChatCall[] = [];
  await withWire(
    (call) => {
      calls.push(call);
      // Held until the client gives up on it, as a real fetch would be.
      const held = Promise.withResolvers<Response>();
      call.signal?.addEventListener("abort", () => held.reject(call.signal?.reason), { once: true });
      return held.promise;
    },
    async () => {
      const client = new LocalLlmClient(
        createConfig({ localLlmUrl: "http://127.0.0.1:4116", localLlmExtractionLaneEnabled: true }),
        undefined,
        stop.signal,
      );
      const pending = client.chatCompletion(user("e"), extraction);
      await eventually(() => calls.length === 1, "the extraction request reaches the wire");
      assert.equal(calls[0].signal?.aborted, false);
      stop.abort();
      // Read at once: without the owner's signal only the request timeout would end it.
      assert.equal(calls[0].signal?.aborted, true, "the lane client must carry its owner's shutdown signal");
      assert.equal(await pending, null);
      assert.equal(calls.length, 1, "no retry after shutdown");
    },
  );
});

test("an explicit per-request model still wins on the lane", async () => {
  const calls: ChatCall[] = [];
  await withWire(
    async (call) => {
      calls.push(call);
      return ok();
    },
    async () => {
      const client = new LocalLlmClient(createConfig({
        localLlmUrl: "http://127.0.0.1:4105",
        localLlmExtractionLaneEnabled: true,
        localLlmExtractionModel: LANE_MODEL,
      }));
      await client.chatCompletion(user("e"), { ...extraction, model: SHARED_MODEL });
      assert.deepEqual(calls.map((call) => [call.port, call.model]), [["4105", SHARED_MODEL]]);
    },
  );
});

// ---- queue isolation ----------------------------------------------------------

test("an oversized summary in flight on the shared client does not hold extraction back", async () => {
  const release = Promise.withResolvers<void>();
  const seen: ChatCall[] = [];
  await withWire(
    async (call) => {
      seen.push(call);
      if (call.operation !== "extraction") await release.promise;
      return ok(call.operation);
    },
    async () => {
      const client = new LocalLlmClient(createConfig({ localLlmUrl: "http://127.0.0.1:4106", localLlmExtractionLaneEnabled: true }));
      const held = client.chatCompletion(user(OVERSIZED_PROMPT), summary);
      await eventually(() => seen.some((call) => call.operation === "lcm-summarize"), "the summary reaches the wire");
      assert.ok(seen[0].promptChars >= OVERSIZED_PROMPT.length);
      // Resolves while the summary is still in flight; before the lane this
      // await could only finish after `release`.
      const extracted = await client.chatCompletion(user("turns"), extraction);
      assert.equal(extracted?.content, "extraction");
      assert.equal(seen.filter((call) => call.operation === "lcm-summarize").length, 1);
      release.resolve();
      assert.equal((await held)?.content, "lcm-summarize");
    },
  );
});

test("control: with the lane off, extraction queues behind the summary on the shared client", async () => {
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  await withWire(
    async (call) => {
      events.push(`${call.operation} sent`);
      if (call.operation !== "extraction") await release.promise;
      events.push(`${call.operation} answered`);
      return ok(call.operation);
    },
    async () => {
      const client = new LocalLlmClient(createConfig({ localLlmUrl: "http://127.0.0.1:4107" }));
      const held = client.chatCompletion(user(OVERSIZED_PROMPT), summary);
      await eventually(() => events.length === 1, "the summary reaches the wire");
      const extracted = client.chatCompletion(user("turns"), extraction);
      // Plenty of turns for a request that was free to go; this one is not.
      for (let turn = 0; turn < 500; turn += 1) await Promise.resolve();
      assert.deepEqual(events, ["lcm-summarize sent"], "extraction must still be queued behind the summary");
      release.resolve();
      assert.equal((await held)?.content, "lcm-summarize");
      assert.equal((await extracted)?.content, "extraction");
      assert.deepEqual(events, ["lcm-summarize sent", "lcm-summarize answered", "extraction sent", "extraction answered"]);
    },
  );
});

// ---- concurrency isolation ----------------------------------------------------

test("extraction does not wait for the shared lane's permits", async () => {
  const release = Promise.withResolvers<void>();
  const seen: ChatCall[] = [];
  await withWire(
    async (call) => {
      seen.push(call);
      if (call.operation !== "extraction") await release.promise;
      return ok(call.operation);
    },
    async () => {
      // A cap of 2 leaves background work one permit; one held summary takes it.
      const config = createConfig({
        localLlmUrl: "http://127.0.0.1:4108",
        localLlmMaxConcurrency: 2,
        localLlmExtractionLaneEnabled: true,
      });
      const summaries = new LocalLlmClient(config);
      const extractor = new LocalLlmClient(config);
      const held = summaries.chatCompletion(user("s1"), summary);
      await eventually(() => seen.length === 1, "the summary takes the shared background permit");
      const blocked = new LocalLlmClient(config).chatCompletion(user("s2"), summary);
      const shared = getLocalLlmConcurrencyLimiter(2);
      await eventually(() => shared.queued === 1, "the second summary queues for the shared permit");
      assert.equal((await extractor.chatCompletion(user("turns"), extraction))?.content, "extraction");
      assert.equal(shared.queued, 1);
      assert.equal(
        seen.filter((call) => call.operation === "lcm-summarize").length,
        1,
        "the second summary is still waiting for the shared permit the first one holds",
      );
      release.resolve();
      assert.equal((await held)?.content, "lcm-summarize");
      assert.equal((await blocked)?.content, "lcm-summarize");
    },
  );
});

test("the lane caps extraction in flight across clients and uses every permit", async () => {
  const release = Promise.withResolvers<void>();
  let inFlight = 0;
  let peak = 0;
  await withWire(
    async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await release.promise;
      inFlight -= 1;
      return ok();
    },
    async () => {
      const config = createConfig({
        localLlmUrl: "http://127.0.0.1:4109",
        localLlmExtractionLaneEnabled: true,
        localLlmExtractionMaxConcurrency: 2,
      });
      // One client per caller, as the live engine and each drain engine have.
      const pending = Array.from({ length: 4 }, (_, index) =>
        new LocalLlmClient(config).chatCompletion(user(`turns ${index}`), extraction));
      const lane = getLocalLlmConcurrencyLimiter(2, "extraction");
      await eventually(
        () => inFlight === 2 && lane.queued === 2,
        "two background-priority extractions hold both lane permits and the other two queue for them",
      );
      assert.equal(lane.inFlight, 2);
      assert.equal(getLocalLlmConcurrencyLimiter(4).inFlight, 0, "extraction takes no shared-lane permit");
      release.resolve();
      const results = await Promise.all(pending);
      assert.equal(results.filter((result) => result?.content === "ok").length, 4);
      assert.equal(peak, 2);
    },
  );
});

// ---- retry and health isolation -----------------------------------------------

test("a rate-limited shared route does not rate-limit or delay the extraction lane", async () => {
  const calls: ChatCall[] = [];
  await withWire(
    async (call) => {
      calls.push(call);
      return call.port === "4110" ? status(429, { "retry-after": "600" }) : ok("extracted");
    },
    async () => {
      const client = new LocalLlmClient(createConfig({
        localLlmUrl: "http://127.0.0.1:4110",
        localLlmExtractionLaneEnabled: true,
        localLlmExtractionUrl: "http://127.0.0.1:4111",
      }));
      const summaryDiag: LocalLlmChatCompletionOptions["failureDiag"] = {};
      assert.equal(await client.chatCompletion(user("s"), { ...summary, failureDiag: summaryDiag }), null);
      assert.equal(failureStatus(summaryDiag), 429);
      const sharedKey = formatLocalLlmPoolKey("http://127.0.0.1:4110", "lcm-summarize");
      assert.ok(endpointBackoffRemainingMs(sharedKey) > 60_000, "the shared route is backing off for minutes");

      const extractionDiag: LocalLlmChatCompletionOptions["failureDiag"] = {};
      const extracted = await client.chatCompletion(user("turns"), { ...extraction, failureDiag: extractionDiag });
      assert.equal(extracted?.content, "extracted");
      assert.equal(failureStatus(extractionDiag), undefined);
      assert.equal(extractionDiag.sawTransientAttempt, undefined);
      assert.equal(endpointBackoffRemainingMs(formatLocalLlmPoolKey("http://127.0.0.1:4111", "extraction")), 0);
      assert.deepEqual(calls.map((call) => [call.operation, call.port]), [["lcm-summarize", "4110"], ["extraction", "4111"]]);
    },
  );
});

test("a rate-limited extraction lane backs off alone; the shared route keeps serving", async () => {
  const calls: ChatCall[] = [];
  await withWire(
    async (call) => {
      calls.push(call);
      return call.port === "4113" ? status(429, { "retry-after": "600" }) : ok("summarized");
    },
    async () => {
      const client = new LocalLlmClient(createConfig({
        localLlmUrl: "http://127.0.0.1:4112",
        localLlmExtractionLaneEnabled: true,
        localLlmExtractionUrl: "http://127.0.0.1:4113",
      }));
      const diag: LocalLlmChatCompletionOptions["failureDiag"] = {};
      assert.equal(await client.chatCompletion(user("turns"), { ...extraction, failureDiag: diag }), null);
      assert.equal(failureStatus(diag), 429);
      assert.ok(endpointBackoffRemainingMs(formatLocalLlmPoolKey("http://127.0.0.1:4113", "extraction")) > 60_000);
      assert.equal((await client.chatCompletion(user("s"), summary))?.content, "summarized");
      assert.equal(endpointBackoffRemainingMs(formatLocalLlmPoolKey("http://127.0.0.1:4112", "lcm-summarize")), 0);
      assert.deepEqual(calls.map((call) => call.port), ["4113", "4112"]);
    },
  );
});

test("a 400 cooldown tripped by another operation does not switch extraction off", async () => {
  const calls: ChatCall[] = [];
  const answer = async (call: ChatCall): Promise<Response> => {
    calls.push(call);
    return call.operation === "extraction" ? ok("extracted") : status(400);
  };
  await withWire(answer, async () => {
    const overrides = { localLlm400TripThreshold: 1, localLlm400CooldownMs: 600_000 };
    const withLane = new LocalLlmClient(createConfig({
      ...overrides,
      localLlmUrl: "http://127.0.0.1:4114",
      localLlmExtractionLaneEnabled: true,
    }));
    assert.equal(await withLane.chatCompletion(user("s"), summary), null);
    assert.equal(await withLane.chatCompletion(user("s"), summary), null);
    assert.equal(calls.length, 1, "the shared client is cooling down: the second summary was not sent");
    assert.equal((await withLane.chatCompletion(user("turns"), extraction))?.content, "extracted");

    // Control: without the lane the same cooldown swallows extraction too.
    const shared = new LocalLlmClient(createConfig({ ...overrides, localLlmUrl: "http://127.0.0.1:4115" }));
    assert.equal(await shared.chatCompletion(user("s"), summary), null);
    assert.equal(await shared.chatCompletion(user("turns"), extraction), null);
    assert.deepEqual(calls.map((call) => [call.operation, call.port]), [
      ["lcm-summarize", "4114"],
      ["extraction", "4114"],
      ["lcm-summarize", "4115"],
    ]);
  });
});
