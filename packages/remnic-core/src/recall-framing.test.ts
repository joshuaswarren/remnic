import assert from "node:assert/strict";
import test from "node:test";

import { renderDeepRecallResult } from "./deep-recall-renderer.js";
import type { DeepRecallResult } from "./deep-recall.js";
import { applyRecallFraming, resolveRecallFraming } from "./recall-framing.js";

/**
 * Opt-in QCQ recall framing (Workbooks #273; arXiv:2612.20740 §5.1): the
 * query is stated before the recalled context and again after it, so a long
 * context block cannot bury the question. Default framing is unchanged.
 */

const BODY = "## Memory Context (Remnic)\n\n- the vendor contract was signed on Tuesday";

test("the framing is off unless the caller opts in", () => {
  assert.equal(resolveRecallFraming(undefined), "default");
  assert.equal(resolveRecallFraming(false), "default");
  assert.equal(resolveRecallFraming(true), "qcq");
});

test("default framing leaves the body byte-identical", () => {
  assert.equal(applyRecallFraming(BODY, "default", "who signed the contract?"), BODY);
});

test("qcq framing states the query before and after the context", () => {
  const framed = applyRecallFraming(BODY, "qcq", "  who signed the contract?  ");

  assert.equal(
    framed,
    [
      "### Query",
      "",
      "who signed the contract?",
      "",
      "### Context",
      "",
      BODY,
      "",
      "### Query",
      "",
      "who signed the contract?",
    ].join("\n"),
  );
  assert.ok(framed.indexOf("who signed") < framed.indexOf("## Memory Context"));
  assert.ok(framed.lastIndexOf("who signed") > framed.indexOf("## Memory Context"));
});

test("qcq framing without a query or a body is a no-op", () => {
  assert.equal(applyRecallFraming(BODY, "qcq", "   "), BODY);
  assert.equal(applyRecallFraming(BODY, "qcq", undefined), BODY);
  assert.equal(applyRecallFraming("", "qcq", "who signed?"), "");
});

const DEEP_RESULT: DeepRecallResult = {
  ok: true,
  entries: [
    { memoryId: "mem-1", content: "The vendor contract was signed on Tuesday.", score: 0.9, origin: "seed" },
  ],
  trace: [{ step: 1, action: "REFINE", detail: "qmd", workingSetSize: 1, frontierSize: 2, durationMs: 3 }],
};

test("deep recall renders QCQ only when asked", () => {
  const plain = renderDeepRecallResult(DEEP_RESULT);

  assert.doesNotMatch(plain, /### Query/);
  assert.match(plain, /# Deep recall/);

  const framed = renderDeepRecallResult(DEEP_RESULT, { qcq: true, query: "who signed?" });

  assert.ok(framed.indexOf("who signed?") < framed.indexOf("## Memories"));
  assert.ok(framed.lastIndexOf("who signed?") > framed.indexOf("## Memories"));
  assert.match(framed, /# Deep recall/);
  assert.match(framed, /## Trace/);
});

test("deep recall failure output is never framed", () => {
  const failed: DeepRecallResult = { ok: false, error: "timeout", entries: [], trace: [] };

  assert.doesNotMatch(renderDeepRecallResult(failed, { qcq: true, query: "who signed?" }), /### Query/);
});
