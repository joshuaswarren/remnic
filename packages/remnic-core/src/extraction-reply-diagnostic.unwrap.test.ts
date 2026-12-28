import assert from "node:assert/strict";
import test from "node:test";

import {
  buildUnusableReplyDiagnostic,
  looksLikeExtractionResultPayload,
  unwrapExtractionResultPayload,
} from "./extraction-reply-diagnostic.js";

const SECRET = "SECRETVALUE-4821";

/** A model that renames the envelope key still names a facts array: `newFacts` is a known alias and must unwrap. */
test("newFacts envelope alias unwraps to a facts payload", () => {
  const parsed = { newFacts: [{ category: "fact", content: "x", confidence: 0.9, tags: [] }] };
  const unwrapped = unwrapExtractionResultPayload(parsed);
  assert.ok(looksLikeExtractionResultPayload(unwrapped));
  assert.deepEqual(unwrapped, { facts: parsed.newFacts });
});

/** The unwrapped payload must round-trip into the same shape the direct facts spelling produces. */
test("direct facts spelling is passed through untouched", () => {
  const parsed = { facts: [{ category: "fact", content: "x" }] };
  assert.deepEqual(unwrapExtractionResultPayload(parsed), parsed);
});

/** A bare single object with category/content keys and no facts array wraps into a one-fact payload. */
test("bare category/content object wraps into a single-fact payload", () => {
  const parsed = { category: "entity", content: "StyleSmuggler is a tool", confidence: 0.8 };
  const unwrapped = unwrapExtractionResultPayload(parsed);
  assert.ok(looksLikeExtractionResultPayload(unwrapped));
  assert.deepEqual(unwrapped, { facts: [parsed] });
});

/** A top-level array of fact-like objects (the envelope object dropped) wraps into a facts payload. */
test("top-level fact array wraps into a facts payload", () => {
  const parsed = [
    { category: "fact", content: "a" },
    { category: "procedure", content: "b" },
    "not-an-object",
  ];
  const unwrapped = unwrapExtractionResultPayload(parsed);
  assert.ok(looksLikeExtractionResultPayload(unwrapped));
  assert.deepEqual(unwrapped, { facts: [parsed[0], parsed[1]] });
});

/** The extractedFacts envelope alias unwraps like newFacts. */
test("extractedFacts envelope alias unwraps to a facts payload", () => {
  const parsed = { extractedFacts: [{ category: "fact", content: "x" }] };
  const unwrapped = unwrapExtractionResultPayload(parsed);
  assert.ok(looksLikeExtractionResultPayload(unwrapped));
  assert.deepEqual(unwrapped, { facts: parsed.extractedFacts });
});

/** Objects with none of the recognized shapes stay unrecognized, so garbage still lands in the diagnostic. */
test("unrelated object shapes stay unrecognized", () => {
  const parsed = { note: SECRET };
  const unwrapped = unwrapExtractionResultPayload(parsed);
  assert.equal(looksLikeExtractionResultPayload(unwrapped), false);
  const diag = buildUnusableReplyDiagnostic(JSON.stringify(parsed), "stop", 0);
  assert.equal(diag.unrecognizedPayloads, 1);
  assert.deepEqual(diag.topLevelKeys, ["note"]);
});
