/**
 * `tools_discover` tool-index lookup latency stays well inside the sub-second
 * recall budget (see mcp-tool-search-bench.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { MCP_TOOL_LOOKUP_BUDGET_MS, runMcpToolSearchBench } from "./mcp-tool-search-bench.js";

test("mcp tool-index lookups stay inside the lookup budget", () => {
  const result = runMcpToolSearchBench({ catalogSize: 80, iterations: 120, warmup: 20 });
  assert.equal(result.catalogSize, 80);
  assert.equal(result.iterations, 120);
  assert.equal(result.queries.length > 0, true);
  assert.equal(result.budgetMs, MCP_TOOL_LOOKUP_BUDGET_MS);
  assert.ok(result.indexed.meanMs >= 0);
  assert.ok(result.indexed.p50Ms <= result.indexed.p95Ms);
  assert.ok(result.indexed.p95Ms <= result.indexed.maxMs);
  assert.ok(
    result.indexed.p50Ms < MCP_TOOL_LOOKUP_BUDGET_MS,
    `median lookup ${result.indexed.p50Ms.toFixed(2)}ms must beat the ${MCP_TOOL_LOOKUP_BUDGET_MS}ms budget`
  );
  assert.equal(result.withinBudget, true);
  assert.ok(result.legacySubstringScan.meanMs >= 0, "legacy baseline is measured too");
});
