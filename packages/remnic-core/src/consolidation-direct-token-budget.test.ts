import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
import { ExtractionEngine } from "./extraction.js";

/** The chat-completions request fields this test asserts on. */
interface CapturedChatRequest {
  max_completion_tokens?: number;
  max_tokens?: number;
}

/** One message of a captured gateway call. */
interface CapturedGatewayMessage {
  role: string;
  content: string;
}

/** The gateway fallback call fields this test asserts on. */
interface CapturedGatewayCall {
  messages: CapturedGatewayMessage[];
  schema: { parse: (data: string) => void };
  options: { maxTokens?: number };
}

/** The gateway fallback result shape this test stubs. */
interface StubGatewayResult {
  result: null;
  failureReason: string;
  errorClass: string;
}

// The gateway consolidation route honors extractionMaxOutputTokens (#3729);
// the direct OpenAI route must use the same budget, not a hardcoded 4096.
test("direct consolidation honors the configured output budget", async () => {
  const engine = new ExtractionEngine(parseConfig({ openaiApiKey: "fixture-key", extractionMaxOutputTokens: 8192 }));
  const requests: CapturedChatRequest[] = [];
  const client = {
    chat: {
      completions: {
        async create(request: CapturedChatRequest) {
          requests.push(request);
          return { choices: [{ message: { content: '{"items":[]}' } }] };
        },
      },
    },
  };
  const fallbackLlm = {
    async parseWithSchemaDetailed(): Promise<StubGatewayResult> {
      return { result: null, failureReason: "no_models", errorClass: "no_models" };
    },
  };
  assert.equal(Reflect.set(engine, "client", client), true);
  assert.equal(Reflect.set(engine, "fallbackLlm", fallbackLlm), true);

  await engine.consolidate([], [], "Synthetic observatory profile");

  assert.equal(requests.length, 1);
  const limit = requests[0].max_completion_tokens ?? requests[0].max_tokens;
  assert.equal(limit, 8192);
});

// The gateway fallback attempt runs before the direct OpenAI route; it must
// request the same configured output budget, not a fixed 4096. The mock
// returns no_models so the direct route then runs as the fallback.
test("gateway consolidation honors the configured output budget", async () => {
  const engine = new ExtractionEngine(parseConfig({ openaiApiKey: "fixture-key", extractionMaxOutputTokens: 8192 }));
  const requests: CapturedChatRequest[] = [];
  const client = {
    chat: {
      completions: {
        async create(request: CapturedChatRequest) {
          requests.push(request);
          return { choices: [{ message: { content: '{"items":[]}' } }] };
        },
      },
    },
  };
  const gatewayCalls: CapturedGatewayCall[] = [];
  const fallbackLlm = {
    async parseWithSchemaDetailed(
      messages: CapturedGatewayMessage[],
      schema: { parse: (data: string) => void },
      options: { maxTokens?: number } = {},
    ): Promise<StubGatewayResult> {
      gatewayCalls.push({ messages, schema, options });
      return { result: null, failureReason: "no_models", errorClass: "no_models" };
    },
  };
  assert.equal(Reflect.set(engine, "client", client), true);
  assert.equal(Reflect.set(engine, "fallbackLlm", fallbackLlm), true);

  await engine.consolidate([], [], "Synthetic observatory profile");

  assert.equal(gatewayCalls.length, 1);
  assert.ok(Array.isArray(gatewayCalls[0].messages));
  assert.equal(gatewayCalls[0].options.maxTokens, 8192);
});
