import assert from "node:assert/strict";
import test from "node:test";

import { getOperation, type OperationContext } from "./access-boundary.js";
import { EngramMcpServer } from "./access-mcp.js";
import type { EngramAccessService } from "./access-service.js";
import { renderDeepRecallResult } from "./deep-recall-renderer.js";
import type { DeepRecallResult } from "./deep-recall.js";
import { applyRecallFraming, resolveRecallFraming } from "./recall-framing.js";
import "./access-operations.js";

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


// ---------------------------------------------------------------------------
// The operation and the MCP surface, not just the renderer
// ---------------------------------------------------------------------------

const DISABLED_RENDERED = "deep recall is disabled; set deepRecall.enabled";
const OK_RENDERED = "# Deep recall\n\nNo memories retrieved.";

type DeepRecallAnswer = DeepRecallResult & { rendered: string };
interface DeepRecallInput {
  query: string;
  qcq?: boolean;
}

function serviceAnswering(answer: DeepRecallAnswer): EngramAccessService {
  const stub: Pick<EngramAccessService, "deepRecall"> = {
    async deepRecall() {
      return answer;
    },
  };
  // SAFETY: deep_recall reads only deepRecall from the service; no other member is reachable here.
  return stub as EngramAccessService;
}

async function runDeepRecall(service: EngramAccessService, input: DeepRecallInput): Promise<{ rendered: string }> {
  const operation = getOperation("deep_recall");
  assert.ok(operation, "the deep_recall operation is registered");
  const outcome = await operation.run(input, { service, authenticatedPrincipal: "operator" });
  // SAFETY: the deep_recall operation resolves to `{ result }` holding the service's answer.
  const payload = outcome as { result: { rendered: string } };
  return payload.result;
}

test("deep_recall keeps what the service rendered unless qcq is asked of a successful call", async () => {
  const disabled = serviceAnswering({ ok: false, error: "disabled", entries: [], trace: [], rendered: DISABLED_RENDERED });

  for (const input of [{ query: "payments" }, { query: "payments", qcq: false }, { query: "payments", qcq: true }]) {
    const out = await runDeepRecall(disabled, input);
    assert.equal(out.rendered, DISABLED_RENDERED, `the service's own words survive ${JSON.stringify(input)}`);
  }

  const ok = serviceAnswering({ ok: true, entries: [], trace: [], rendered: OK_RENDERED });
  assert.equal((await runDeepRecall(ok, { query: "payments" })).rendered, OK_RENDERED, "no opt-in, no change");
  assert.equal(
    (await runDeepRecall(ok, { query: "payments", qcq: true })).rendered,
    applyRecallFraming(OK_RENDERED, "qcq", "payments"),
  );
});

interface ListedTool {
  name: string;
  inputSchema: { properties: Record<string, { type?: string }> };
}

interface McpReplyResult {
  tools?: ListedTool[];
  isError?: boolean;
  content?: Array<{ text?: string }>;
}
interface McpEnvelope {
  error?: { message?: string };
  result?: McpReplyResult;
}

/** The JSON-RPC reply envelope `handleRequest` resolves to (same alias as mcp-tool-profile.test.ts). */
type McpReply = Awaited<ReturnType<EngramMcpServer["handleRequest"]>>;

function envelope(reply: McpReply): McpEnvelope | null {
  // SAFETY: JSON-RPC replies carry `error` and `result` at the top level; tests read only those two.
  return reply as McpEnvelope | null;
}

function fullProfileServer(answer: DeepRecallAnswer): EngramMcpServer {
  return new EngramMcpServer(serviceAnswering(answer), { toolProfile: "full" });
}

test("tools/list advertises qcq on deep recall under both of its names", async () => {
  const reply = envelope(
    await fullProfileServer({ ok: true, entries: [], trace: [], rendered: OK_RENDERED }).handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
  );

  for (const name of ["engram.deep_recall", "remnic_deep_recall"]) {
    const tool = reply?.result?.tools?.find((candidate) => candidate.name === name);
    assert.ok(tool, `${name} is listed`);
    assert.equal(tool.inputSchema.properties.qcq?.type, "boolean", `${name} accepts qcq`);
  }
});

test("tools/call carries qcq to deep recall, and a disabled answer keeps its remediation", async () => {
  const call = async (answer: DeepRecallAnswer, args: DeepRecallInput): Promise<McpEnvelope | null> =>
    envelope(
      await fullProfileServer(answer).handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "remnic_deep_recall", arguments: args },
      }),
    );

  const disabled = await call({ ok: false, error: "disabled", entries: [], trace: [], rendered: DISABLED_RENDERED }, { query: "payments", qcq: true });
  assert.ok(disabled && !disabled.error && !disabled.result?.isError, "a strict client's qcq is accepted");
  assert.match(disabled?.result?.content?.[0]?.text ?? "", /set deepRecall\.enabled/, "the remediation reaches the caller");

  const framed = await call({ ok: true, entries: [], trace: [], rendered: OK_RENDERED }, { query: "payments", qcq: true });
  assert.match(framed?.result?.content?.[0]?.text ?? "", /### Query/);
});
