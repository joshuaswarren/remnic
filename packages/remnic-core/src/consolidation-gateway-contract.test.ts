import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
import { ExtractionEngine } from "./extraction.js";
import { CONSOLIDATION_RESPONSE_SCHEMA } from "./extraction-prompt.js";
import { FallbackLlmClient, type StructuredParseFailure } from "./fallback-llm.js";
import { log } from "./logger.js";

test("gateway consolidation sends its response contract and reports parser failure", async (t) => {
  const config = parseConfig({ modelSource: "gateway", extractionMaxOutputTokens: 8192 });
  const engine = new ExtractionEngine(config);
  const warnings = t.mock.method(log, "warn", (..._args: Parameters<typeof log.warn>) => {});
  const gateway = t.mock.method(
    FallbackLlmClient.prototype,
    "parseWithSchemaDetailed",
    async (..._args: Parameters<FallbackLlmClient["parseWithSchemaDetailed"]>): Promise<StructuredParseFailure> => ({
      result: null,
      failureReason: "schema_rejection",
      errorClass: "schema_rejection",
    }),
  );

  await engine.consolidate([], [], "Synthetic observatory profile");

  assert.equal(gateway.mock.callCount(), 1);
  const [messages, , options] = gateway.mock.calls[0].arguments;
  assert.ok(messages.some(({ content }) => content.includes(CONSOLIDATION_RESPONSE_SCHEMA)));
  assert.equal(options?.maxTokens, 8192);
  assert.ok(warnings.mock.calls.some(({ arguments: [message] }) =>
    String(message).includes("schema_rejection")));
});
