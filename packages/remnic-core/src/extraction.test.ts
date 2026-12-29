/**
 * Extraction failure-classification tests (extraction hot-loop hardening).
 *
 * The retry/backoff + circuit-breaker layer keys off `ExtractionFailureClass`.
 * These tests lock the mapping from synthetic provider errors (429/500/401/
 * no-models/parse-empty) to the coarse class, reusing the shared
 * `isTransientHttpError` classifier rather than a bespoke copy.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
import { classifyExtractionThrownError, classifyFallbackParseFailure, ExtractionEngine, formatExtractionParseFailureLog } from "./extraction.js";
import { classifyLocalLlmRejected, LocalLlmRejectedError } from "./extraction-error-classification.js";
import { log } from "./logger.js";

test("extraction names OPENAI_API_KEY only when no model can serve the request (#4258)", async (t) => {
  const warnings = t.mock.method(log, "warn", (..._args: Parameters<typeof log.warn>) => {});
  const engine = new ExtractionEngine({ ...parseConfig({}), openaiApiKey: undefined });
  const messages = () => warnings.mock.calls.map(({ arguments: [message] }) => message).join("\n");
  assert.doesNotMatch(messages(), /OpenAI API key|OPENAI_API_KEY/);
  const result = await engine.extract([
    { role: "user", content: "Remember that I prefer green over blue for project Moonlight.", timestamp: "2026-01-01T12:00:00Z" },
  ]);
  assert.equal(result.extractionFailureClass, "auth_config");
  assert.match(messages(), /set OPENAI_API_KEY for direct OpenAI extraction/);
});

test("classifyExtractionThrownError: 401/403 → auth_config", () => {
  assert.equal(classifyExtractionThrownError({ status: 401 }), "auth_config");
  assert.equal(classifyExtractionThrownError({ status: 403 }), "auth_config");
  assert.equal(classifyExtractionThrownError({ statusCode: 401 }), "auth_config");
});

test("classifyExtractionThrownError: 429/5xx → provider_retryable", () => {
  assert.equal(classifyExtractionThrownError({ status: 429 }), "provider_retryable");
  assert.equal(classifyExtractionThrownError({ status: 500 }), "provider_retryable");
  assert.equal(classifyExtractionThrownError({ status: 503 }), "provider_retryable");
});

test("classifyExtractionThrownError: bare network error / statusless failure → provider_retryable (fail-open toward retry)", () => {
  assert.equal(classifyExtractionThrownError(new Error("socket hang up")), "provider_retryable");
  // A bare Error carries no status — the shared classifier treats it as a plain
  // network failure (a local endpoint coming back up drains it).
  assert.equal(classifyExtractionThrownError(new Error("model produced unparseable output")), "provider_retryable");
  // Unknown non-HTTP failures stay retryable: an innocent buffered window is
  // never silently dead-lettered for a failure shape nobody classified.
  assert.equal(classifyExtractionThrownError(null), "provider_retryable");
  assert.equal(classifyExtractionThrownError("not an object"), "provider_retryable");
});

test("classifyExtractionThrownError: input-refusing terminal status → provider_permanent", () => {
  // 400/413/422 refuse THIS request — a resend of the identical payload can
  // never succeed, so the fingerprint dead-letters at its attempt cap.
  assert.equal(classifyExtractionThrownError({ status: 400 }), "provider_permanent");
  assert.equal(classifyExtractionThrownError({ status: 413 }), "provider_permanent");
  assert.equal(classifyExtractionThrownError({ status: 422 }), "provider_permanent");
  assert.equal(classifyExtractionThrownError({ statusCode: 400 }), "provider_permanent");
});

test("classifyExtractionThrownError: other terminal status → auth_config (setup problem, not the chunk's)", () => {
  // A missing route or model is the endpoint setup's problem — the breaker
  // opens instead of dropping innocent windows.
  assert.equal(classifyExtractionThrownError({ status: 404 }), "auth_config");
  assert.equal(classifyExtractionThrownError({ status: 405 }), "auth_config");
  assert.equal(classifyExtractionThrownError({ status: 410 }), "auth_config");
  // `statusCode` spellings resolve the same way: the recognized status — not a
  // statusless transient fallback — decides retryability (405/410 included).
  assert.equal(classifyExtractionThrownError({ statusCode: 404 }), "auth_config");
  assert.equal(classifyExtractionThrownError({ statusCode: 405 }), "auth_config");
  assert.equal(classifyExtractionThrownError({ statusCode: 410 }), "auth_config");
});

test("classifyExtractionThrownError: statusCode transient statuses stay provider_retryable", () => {
  assert.equal(classifyExtractionThrownError({ statusCode: 429 }), "provider_retryable");
  assert.equal(classifyExtractionThrownError({ statusCode: 503 }), "provider_retryable");
});

test("classifyExtractionThrownError: parameter/config 400 stays auth_config; input-refusal 400 stays provider_permanent", () => {
  // The fallback-llm unsupported-`temperature` shape — a setup failure, retained.
  assert.equal(
    classifyExtractionThrownError({ status: 400, message: "Unsupported parameter: 'temperature' is not supported with this model." }),
    "auth_config",
  );
  assert.equal(classifyExtractionThrownError({ statusCode: 400, message: "unknown parameter: 'top_k'" }), "auth_config");
  assert.equal(classifyExtractionThrownError({ status: 400, code: "unsupported_parameter", param: "temperature" }), "auth_config");
  assert.equal(classifyExtractionThrownError({ status: 400, code: "http_4xx_parameter" }), "auth_config");
  assert.equal(classifyExtractionThrownError({ status: 400, error: { code: "unknown_parameter" } }), "auth_config");
  // Ambiguous and content-refusing 400s still dead-letter as input refusals —
  // including a bare `unexpected value` phrase that names the payload, not a
  // request parameter (#3757).
  assert.equal(classifyExtractionThrownError({ status: 400, message: "content violates the provider usage policy" }), "provider_permanent");
  assert.equal(classifyExtractionThrownError({ status: 400, message: "Input content rejected: unexpected value in messages[0].content" }), "provider_permanent");
  assert.equal(classifyExtractionThrownError({ status: 400 }), "provider_permanent");
});

test("classifyExtractionThrownError: a refusal beside a transient sibling attempt stays retryable", () => {
  // Model-chain exhaustion where an earlier attempt failed transiently is not
  // conclusive proof the window is unextractable — the drain's own bound governs.
  assert.equal(classifyExtractionThrownError({ status: 413, transientAttemptSeen: true }), "provider_retryable");
  assert.equal(classifyExtractionThrownError({ status: 422, transientAttemptSeen: true }), "provider_retryable");
  assert.equal(classifyExtractionThrownError({ status: 413, transientAttemptSeen: false }), "provider_permanent");
  assert.equal(classifyExtractionThrownError({ status: 413 }), "provider_permanent");
});

test("classifyLocalLlmRejected: status-bearing rejections dead-letter, statusless is local_llm_parse_rejected", () => {
  // 400/413/422 refuse THIS input (localRejectionStatus already filtered the set):
  // bounded by the permanent cap, not by the parse_empty long-park.
  assert.equal(classifyLocalLlmRejected(new LocalLlmRejectedError(400)), "provider_permanent");
  assert.equal(classifyLocalLlmRejected(new LocalLlmRejectedError(413)), "provider_permanent");
  assert.equal(classifyLocalLlmRejected(new LocalLlmRejectedError(422)), "provider_permanent");
  assert.equal(classifyLocalLlmRejected(new LocalLlmRejectedError(undefined)), "local_llm_parse_rejected");
  assert.equal(classifyLocalLlmRejected(new LocalLlmRejectedError(400, "length")), "output_truncated");
  // A parameter-refusing 400 is the endpoint setup's problem: retained, never dropped.
  assert.equal(classifyLocalLlmRejected(new LocalLlmRejectedError(400, undefined, true)), "auth_config");
});

test("classifyFallbackParseFailure: maps the gateway parse-failure reasons", () => {
  assert.equal(classifyFallbackParseFailure("no_models"), "auth_config");
  assert.equal(classifyFallbackParseFailure("http_error"), "provider_retryable");
  assert.equal(classifyFallbackParseFailure("empty"), "parse_empty");
  assert.equal(classifyFallbackParseFailure("schema_rejection"), "parse_empty");
  assert.equal(classifyFallbackParseFailure("timeout"), "provider_retryable");
});

test("formatExtractionParseFailureLog keeps the greppable prefix and distinct fields", () => {
  const line = formatExtractionParseFailureLog({
    failureReason: "http_error",
    attemptedModel: "openai/test-model",
    httpStatus: 502,
    errorClass: "http_5xx",
    traceId: "trace-1",
  });
  assert.match(line, /^extraction fallback returned no parsed output /);
  assert.match(line, /failureReason=http_error/);
  assert.match(line, /modelUsed=openai\/test-model/);
  assert.match(line, /errorClass=http_5xx/);
  assert.match(line, /httpStatus=502/);
  assert.match(line, /traceId=trace-1/);
});
