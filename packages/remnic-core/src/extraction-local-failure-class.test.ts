import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
import { ExtractionEngine } from "./extraction.js";
import { LocalLlmRejectedError } from "./extraction-error-classification.js";
import type { BufferTurn } from "./types.js";

// Follow-up to #3266: the trigger drain drops a chunk after N failures, but not for an outage. Whether a local-model failure
// is the chunk's fault is decided here, by what the local endpoint did.
const TURNS: BufferTurn[] = [
  { role: "user", content: "I keep my backups on the NAS in the garage.", timestamp: "2026-10-30T01:00:00.000Z" },
  { role: "assistant", content: "Noted.", timestamp: "2026-10-30T01:00:05.000Z" },
];

type LocalMessages = Array<{ role: string; content: string }>;
type LocalStub = (messages: LocalMessages, options: { failureDiag?: { lastError?: Error; sawTransientAttempt?: boolean } }) => Promise<{ content: string } | null>;

async function extractWith(local: LocalStub) {
  const engine = new ExtractionEngine(parseConfig({ localLlmEnabled: true, localLlmModel: "fixture-local", localLlmFallback: false }));
  const modelRegistry = { calculateContextSizes: () => ({ maxInputChars: 8_000, maxOutputTokens: 1_000, description: "fixture" }) };
  assert.equal(Reflect.set(engine, "localLlm", { chatCompletion: local }), true);
  assert.equal(Reflect.set(engine, "modelRegistry", modelRegistry), true);
  return await engine.extract(TURNS);
}

const withStatus = (status: number) => Object.assign(new Error("local LLM http failure"), { status });

test("a local endpoint that answers with something unusable rejects the chunk: local_llm_parse_rejected", async () => {
  const result = await extractWith(async () => ({ content: "I cannot help with that request." }));
  assert.equal(result.extractionFailure, "local_llm_error");
  // The endpoint answered with no parseable payload and no refusal status: a
  // retry at the same prompt and ceiling cannot fix it, so the run layer
  // dead-letters the fingerprint instead of retrying it forever.
  assert.equal(result.extractionFailureClass, "local_llm_parse_rejected");
});

test("a local endpoint that answers with a client error rejects the chunk: provider_permanent", async () => {
  // Status-bearing rejections (400/413/422 — the droppable set) dead-letter at
  // the permanent cap instead of parking at the parse_empty cap (#3757).
  for (const status of [400, 413, 422]) {
    const result = await extractWith(async (_messages, options) => {
      if (options.failureDiag) options.failureDiag.lastError = withStatus(status);
      return null;
    });
    assert.equal(result.extractionFailureClass, "provider_permanent", `HTTP ${status}`);
  }
});

test("not the chunk's fault: unreachable, timeout, 5xx, 429, auth and a wrong model or route (404) stay provider_retryable", async () => {
  // A null reply with NO recorded status is the endpoint refusing to speak:
  // unreachable, timeout, 5xx and 429 all land here via `localRejectionStatus`
  // and stay retryable. A null reply with a droppable status (401/403/404/405/
  // 410) also retries - the endpoint refused, but another window may pass.
  const outage = await extractWith(async () => null);
  assert.equal(outage.extractionFailure, "local_llm_unavailable");
  assert.equal(outage.extractionFailureClass, "provider_retryable");
  for (const status of [401, 403, 404, 405, 408, 410, 429, 500, 503]) {
    const result = await extractWith(async (_messages, options) => {
      if (options.failureDiag) options.failureDiag.lastError = withStatus(status);
      return null;
    });
    assert.equal(result.extractionFailureClass, "provider_retryable", `HTTP ${status}`);
  }
});

const GATEWAY_400 = { result: null, failureReason: "http_error" as const, httpStatus: 400, errorClass: "http_4xx", sawTransientAttempt: false };

// A transient primary failure (timeout/5xx/429) makes a later terminal-looking
// gateway refusal inconclusive — the window must stay retryable under the
// drain's own bound instead of dead-lettering (#3757, codex P1).
test("transient primary + terminal-looking gateway refusal stays provider_retryable", async () => {
  for (const status of [408, 429, 500, 503]) {
    const engine = new ExtractionEngine(parseConfig({ localLlmEnabled: true, localLlmModel: "fixture-local", localLlmFallback: true, openaiApiKey: false }));
    const modelRegistry = { calculateContextSizes: () => ({ maxInputChars: 8_000, maxOutputTokens: 1_000, description: "fixture" }) };
    assert.equal(Reflect.set(engine, "modelRegistry", modelRegistry), true);
    assert.equal(Reflect.set(engine, "localLlm", { async chatCompletion() { throw withStatus(status); } }), true);
    assert.equal(Reflect.set(engine, "fallbackLlm", { async parseWithSchemaDetailed() { return GATEWAY_400; } }), true);
    const result = await engine.extract(TURNS);
    assert.equal(result.extractionFailure, "fallback_no_parsed_output", `HTTP ${status}`);
    assert.equal(result.extractionFailureClass, "provider_retryable", `HTTP ${status}`);
  }
});

test("transient direct-client failure + terminal-looking gateway refusal stays provider_retryable", async () => {
  const engine = new ExtractionEngine(parseConfig({ openaiApiKey: "fixture-key" }));
  const client = { chat: { completions: { async create() { throw withStatus(503); } } } };
  assert.equal(Reflect.set(engine, "client", client), true);
  assert.equal(Reflect.set(engine, "fallbackLlm", { async parseWithSchemaDetailed() { return GATEWAY_400; } }), true);
  const result = await engine.extract(TURNS);
  assert.equal(result.extractionFailureClass, "provider_retryable");
});

test("a permanent primary refusal does not rescue a terminal gateway refusal", async () => {
  // A droppable-status local rejection is permanent evidence about the window
  // itself — two refusals agree, so the class stays provider_permanent.
  const engine = new ExtractionEngine(parseConfig({ localLlmEnabled: true, localLlmModel: "fixture-local", localLlmFallback: true, openaiApiKey: false }));
  const modelRegistry = { calculateContextSizes: () => ({ maxInputChars: 8_000, maxOutputTokens: 1_000, description: "fixture" }) };
  assert.equal(Reflect.set(engine, "modelRegistry", modelRegistry), true);
  assert.equal(Reflect.set(engine, "localLlm", { async chatCompletion() { throw new LocalLlmRejectedError(400); } }), true);
  assert.equal(Reflect.set(engine, "fallbackLlm", { async parseWithSchemaDetailed() { return GATEWAY_400; } }), true);
  const result = await engine.extract(TURNS);
  assert.equal(result.extractionFailureClass, "provider_permanent");
});

// The null-return path carries the same evidence as a throw: LocalLlmClient
// records transient attempts on failureDiag.sawTransientAttempt and returns
// null (#3757).
test("a null local reply carrying transient diag evidence keeps a terminal gateway refusal retryable", async () => {
  for (const status of [429, 500, 503]) {
    const engine = new ExtractionEngine(parseConfig({ localLlmEnabled: true, localLlmModel: "fixture-local", localLlmFallback: true, openaiApiKey: false }));
    const modelRegistry = { calculateContextSizes: () => ({ maxInputChars: 8_000, maxOutputTokens: 1_000, description: "fixture" }) };
    assert.equal(Reflect.set(engine, "modelRegistry", modelRegistry), true);
    const local = {
      async chatCompletion(_messages: LocalMessages, options: { failureDiag?: { lastError?: Error; sawTransientAttempt?: boolean } }) {
        if (options.failureDiag) {
          options.failureDiag.lastError = withStatus(status);
          options.failureDiag.sawTransientAttempt = true;
        }
        return null;
      },
    };
    assert.equal(Reflect.set(engine, "localLlm", local), true);
    assert.equal(Reflect.set(engine, "fallbackLlm", { async parseWithSchemaDetailed() { return GATEWAY_400; } }), true);
    const result = await engine.extract(TURNS);
    assert.equal(result.extractionFailureClass, "provider_retryable", `HTTP ${status}`);
  }
});

test("an empty local reply with no diag evidence keeps a gateway refusal permanent", async () => {
  // An HTTP-200 empty completion records nothing on the diagnostic — an absent
  // lastError is NOT a transient attempt, so the refusal dead-letters (#3757).
  const engine = new ExtractionEngine(parseConfig({ localLlmEnabled: true, localLlmModel: "fixture-local", localLlmFallback: true, openaiApiKey: false }));
  const modelRegistry = { calculateContextSizes: () => ({ maxInputChars: 8_000, maxOutputTokens: 1_000, description: "fixture" }) };
  assert.equal(Reflect.set(engine, "modelRegistry", modelRegistry), true);
  assert.equal(Reflect.set(engine, "localLlm", { async chatCompletion() { return null; } }), true);
  assert.equal(Reflect.set(engine, "fallbackLlm", { async parseWithSchemaDetailed() { return GATEWAY_400; } }), true);
  const result = await engine.extract(TURNS);
  assert.equal(result.extractionFailureClass, "provider_permanent");
});

test("a throw after a recorded transient attempt keeps a gateway refusal retryable", async () => {
  // A retried 5xx followed by an unusable reply throws a statusless rejection:
  // the class is parse_empty but the diagnostic flag still proves the attempt.
  const engine = new ExtractionEngine(parseConfig({ localLlmEnabled: true, localLlmModel: "fixture-local", localLlmFallback: true, openaiApiKey: false }));
  const modelRegistry = { calculateContextSizes: () => ({ maxInputChars: 8_000, maxOutputTokens: 1_000, description: "fixture" }) };
  assert.equal(Reflect.set(engine, "modelRegistry", modelRegistry), true);
  const local = {
    async chatCompletion(_messages: LocalMessages, options: { failureDiag?: { sawTransientAttempt?: boolean } }) {
      if (options.failureDiag) options.failureDiag.sawTransientAttempt = true;
      throw new LocalLlmRejectedError(undefined);
    },
  };
  assert.equal(Reflect.set(engine, "localLlm", local), true);
  assert.equal(Reflect.set(engine, "fallbackLlm", { async parseWithSchemaDetailed() { return GATEWAY_400; } }), true);
  const result = await engine.extract(TURNS);
  assert.equal(result.extractionFailureClass, "provider_retryable");
});

test("a null local reply carrying non-transient diag evidence keeps the refusal permanent", async () => {
  // A missing route/model (404) is the endpoint setup's problem, not a
  // transient attempt — the gateway refusal must still dead-letter.
  const engine = new ExtractionEngine(parseConfig({ localLlmEnabled: true, localLlmModel: "fixture-local", localLlmFallback: true, openaiApiKey: false }));
  const modelRegistry = { calculateContextSizes: () => ({ maxInputChars: 8_000, maxOutputTokens: 1_000, description: "fixture" }) };
  assert.equal(Reflect.set(engine, "modelRegistry", modelRegistry), true);
  const local = {
    async chatCompletion(_messages: LocalMessages, options: { failureDiag?: { lastError?: Error } }) {
      if (options.failureDiag) options.failureDiag.lastError = withStatus(404);
      return null;
    },
  };
  assert.equal(Reflect.set(engine, "localLlm", local), true);
  assert.equal(Reflect.set(engine, "fallbackLlm", { async parseWithSchemaDetailed() { return GATEWAY_400; } }), true);
  const result = await engine.extract(TURNS);
  assert.equal(result.extractionFailureClass, "provider_permanent");
});
