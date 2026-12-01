import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
import type { LocalFailureDiag } from "./extraction-error-classification.js";
import { ExtractionEngine } from "./extraction.js";
import { initLogger, resetLogger } from "./logger.js";
import type { BufferTurn } from "./types.js";

const SECRET = "SECRETVALUE-4821";
const TURNS: BufferTurn[] = [
  { role: "user", content: "I keep my backups on the NAS in the garage.", timestamp: "2026-10-30T01:00:00.000Z" },
  { role: "assistant", content: "Noted.", timestamp: "2026-10-30T01:00:05.000Z" },
];
const MARKER = "unusable local reply";

type LocalMessages = Array<{ role: string; content: string }>;
type LocalStub = (messages: LocalMessages, options: { failureDiag?: LocalFailureDiag }) => Promise<{ content: string } | null>;

/**
 * Runs one full extraction against a stubbed local LLM and captures every warn
 * line. Fallback is disabled so the local path's rejection is the failure under
 * test, and the logger is always restored.
 */
async function extractCapturingWarns(local: LocalStub) {
  const engine = new ExtractionEngine(parseConfig({ localLlmEnabled: true, localLlmModel: "fixture-local", localLlmFallback: false }));
  const modelRegistry = { calculateContextSizes: () => ({ maxInputChars: 8_000, maxOutputTokens: 1_000, description: "fixture" }) };
  assert.equal(Reflect.set(engine, "localLlm", { chatCompletion: local }), true);
  assert.equal(Reflect.set(engine, "modelRegistry", modelRegistry), true);
  const warns: string[] = [];
  initLogger({
    info() {},
    warn: (msg, ...args) => warns.push([msg, ...args.map(String)].join(" ")),
    error() {},
  });
  try {
    return { result: await engine.extract(TURNS), warns };
  } finally {
    resetLogger();
  }
}

/** End-to-end pin: a length-truncated reply is its own class (#3521), exactly one diagnostic carrying the output ceiling, and no reply fragment in any warn line. */
test("a length-truncated unusable reply classifies output_truncated and logs the ceiling", async () => {
  const reply = `Here is my analysis of ${SECRET}: nothing durable was said.`;
  const { result, warns } = await extractCapturingWarns(async (_messages, options) => {
    if (options.failureDiag) options.failureDiag.finishReason = "length";
    return { content: reply };
  });
  assert.equal(result.extractionFailure, "local_llm_error");
  assert.equal(result.extractionFailureClass, "output_truncated");
  const lines = warns.filter((w) => w.includes(MARKER));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, new RegExp(`replyChars=${reply.length} finishReason=length startsWithBrace=false jsonCandidates=1 parsedAnyJson=false unrecognizedPayloads=0 topLevelKeys= partialFacts=0 maxOutputTokens=1000`));
  assert.ok(warns.some((w) => w.includes("LocalLlmRejectedError: local LLM answered with unusable content")));
  for (const warn of warns) {
    assert.equal(warn.includes(SECRET), false);
    assert.equal(warn.includes("nothing durable"), false);
  }
});

/** Wrong-shape JSON end to end: identifier key names reported, values and non-identifier keys suppressed even when they hold the secret. */
test("wrong-shape JSON: key names are reported, values and unsafe keys are not", async () => {
  const reply = JSON.stringify({ summary: SECRET, "user@example.com": 1 });
  const { result, warns } = await extractCapturingWarns(async () => ({ content: reply }));
  assert.equal(result.extractionFailureClass, "local_llm_parse_rejected");
  const lines = warns.filter((w) => w.includes(MARKER));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /startsWithBrace=true jsonCandidates=1 parsedAnyJson=true unrecognizedPayloads=1 topLevelKeys=summary partialFacts=0/);
  for (const warn of warns) {
    assert.equal(warn.includes(SECRET), false);
    assert.equal(warn.includes("user@example.com"), false);
  }
});

/** The empty-content rejection site: the same single-line diagnostic with no reply at all, and the HTTP status classification survives. */
test("a rejected request (HTTP 400, no reply) logs the same diagnostic once and keeps its status", async () => {
  const { result, warns } = await extractCapturingWarns(async (_messages, options) => {
    if (options.failureDiag) options.failureDiag.lastError = Object.assign(new Error("local LLM http failure"), { status: 400 });
    return null;
  });
  // A status-bearing refusal is provider_permanent (#3757): the status still
  // classifies the window even though no reply text arrived to parse.
  assert.equal(result.extractionFailureClass, "provider_permanent");
  const lines = warns.filter((w) => w.includes(MARKER));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /replyChars=0 /);
  assert.ok(warns.some((w) => w.includes("LocalLlmRejectedError: local LLM rejected the input (HTTP 400)")));
});

/** wAX CHANGES on the envelope-tolerance PR: a drifted reply that normalises to zero facts must not become an empty success — it keeps the LocalLlmRejectedError fallback alive. */
test("drifted envelope with an empty array is rejected, not returned as an empty success", async () => {
  const { result, warns } = await extractCapturingWarns(async () => ({ content: '{"extractedFacts": []}' }));
  assert.equal(result.extractionFailure, "local_llm_error");
  assert.ok(warns.some((w) => w.includes("LocalLlmRejectedError: local LLM answered with unusable content")));
});

/** The same drifted-empty shape in front of a good candidate: the good candidate wins. */
test("drifted empty envelope does not shadow a later usable candidate", async () => {
  const good = '{"facts": [{"category": "fact", "content": "backups on the NAS in the garage", "confidence": 0.9, "tags": []}]}';
  const { result, warns } = await extractCapturingWarns(async () => ({
    content: `{"extractedFacts": []} trailing note ${SECRET} ${good}`,
  }));
  assert.equal(result.extractionFailure, undefined);
  assert.equal(result.facts?.length, 1);
  for (const warn of warns) assert.equal(warn.includes(SECRET), false);
});

/** Canonical empty answers stay legitimate: an unchanged payload that normalises empty returns an empty success with no reject. */
test("canonical facts empty array stays an empty success", async () => {
  const { result, warns } = await extractCapturingWarns(async () => ({ content: '{"facts": []}' }));
  assert.equal(result.extractionFailure, undefined);
  assert.equal(result.facts?.length, 0);
  assert.equal(warns.some((w) => w.includes(MARKER)), false);
});

/** w9K CHANGES: a COMPLETE multi-fact drifted reply keeps every fact with its tags — partial recovery (which strips tags) must not preempt the collected drifted candidates. */
test("complete multi-fact drifted reply keeps all facts and their tags", async () => {
  const reply =
    '{"category": "fact", "content": "I keep my backups", "confidence": 0.9, "tags": ["ops"]}\n' +
    '{"category": "fact", "content": "backups on the NAS in the garage", "confidence": 0.9, "tags": ["nas"]}';
  const { result, warns } = await extractCapturingWarns(async () => ({ content: reply }));
  assert.equal(result.extractionFailure, undefined);
  assert.equal(result.facts?.length, 2);
  assert.deepEqual(result.facts?.map((f: { tags?: string[] }) => f.tags), [["ops"], ["nas"]]);
  assert.equal(warns.some((w) => w.includes(MARKER)), false);
});

/** CodeRabbit thread on the unwrap: a reply truncated inside the facts array must recover every complete fact via partial extraction, not stop at the first bare fact the scanner yields. */
test("truncated facts envelope recovers all complete facts", async () => {
  const reply =
    '{"facts":[{"category":"fact","content":"I keep my backups","confidence":0.9,"tags":[]},{"category":"fact","content":"backups on the NAS in the garage","confidence":0.9,"tags":[]},';
  const { result, warns } = await extractCapturingWarns(async () => ({ content: reply }));
  assert.equal(result.extractionFailure, undefined);
  assert.equal(result.facts?.length, 2);
  assert.equal(warns.some((w) => w.includes(MARKER)), false);
});
