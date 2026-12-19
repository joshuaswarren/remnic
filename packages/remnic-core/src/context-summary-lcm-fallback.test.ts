import assert from "node:assert/strict";
import test from "node:test";

import { estimateTokenCount } from "./token-estimate.js";
import { summarizeContextPure } from "./context-summary.js";
import { scaleLcmSummarizeBudget } from "./lcm-summarize-budget.js";

test("#14751 accepts LLM output within LCM maxCompletion budget (2× target)", async () => {
  const targetTokens = 64;
  const budget = scaleLcmSummarizeBudget("short batch", targetTokens);
  const padded = "summary ".repeat(50);
  assert.ok(
    estimateTokenCount(padded) > targetTokens * 1.5,
    "fixture must exceed the old 1.5× rejection threshold",
  );
  assert.ok(
    estimateTokenCount(padded) <= budget.maxCompletionTokens,
    "fixture must fit orchestrator completion budget",
  );

  const result = await summarizeContextPure("conversation text", targetTokens, "auto", {
    llm: async () => padded,
  });
  assert.equal(result.method, "llm");
  assert.equal(result.escalation, 0);
  assert.equal(result.fallbackReason, undefined);
});

test("#14751 records telemetry_prefilter on mechanical deterministic summaries", async () => {
  const telemetry = [
    "[user] [Action 1]: right",
    "[assistant] [Observation 1]: moved",
    "[user] [Action 2]: up",
    "[assistant] [Observation 2]: wall",
    "[user] [Action 3]: left",
    "[assistant] [Observation 3]: moved",
    "[user] [Action 4]: wait",
    "[assistant] [Observation 4]: noop",
  ].join("\n");

  const result = await summarizeContextPure(telemetry, 64, "auto", {
    telemetryPrefilterEnabled: true,
    llm: async () => {
      throw new Error("must not call llm");
    },
  });
  assert.equal(result.method, "deterministic");
  assert.equal(result.fallbackReason, "telemetry_prefilter");
});

test("#14751 surfaces llm_error when the LLM seam throws", async () => {
  const result = await summarizeContextPure("text", 32, "auto", {
    llm: async () => {
      throw new Error("provider timeout");
    },
  });
  assert.equal(result.method, "deterministic");
  assert.equal(result.fallbackReason, "llm_error");
});

test("#14751 surfaces llm_over_budget before deterministic fallback", async () => {
  const huge = "word ".repeat(500);
  const result = await summarizeContextPure("text", 32, "auto", {
    llm: async () => huge,
  });
  assert.equal(result.method, "deterministic");
  assert.equal(result.fallbackReason, "llm_over_budget");
});
