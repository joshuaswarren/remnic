/**
 * Cached TF-IDF index for the MCP tool catalogue (`tools_discover`).
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { McpTool } from "./access-mcp.js";
import {
  buildMcpToolSearchIndex,
  documentContainsQuery,
  documentMatchesAllQueryTerms,
  getMcpToolSearchIndex,
  mcpToolQueryTerms,
  scoreMcpToolDocument,
  tokenizeMcpToolSearchText,
} from "./mcp-tool-search-index.js";

function tool(name: string, description: string): McpTool {
  return { name, description, inputSchema: { type: "object" } };
}

const FIXTURE_TOOLS: readonly McpTool[] = [
  tool("remnic_memory_get", "Fetch one memory by id."),
  tool("remnic_memory_search", "Search memories."),
  tool("remnic_graph_status", "Report graph health."),
];

test("tokenizeMcpToolSearchText splits snake_case names, lowercases, and drops short tokens", () => {
  assert.deepEqual(tokenizeMcpToolSearchText("remnic_memory_get"), ["remnic", "memory", "get"]);
  assert.deepEqual(tokenizeMcpToolSearchText("Memory_GET"), ["memory", "get"]);
  assert.deepEqual(tokenizeMcpToolSearchText("a b cd e"), ["cd"], "one-character tokens are dropped");
  assert.deepEqual(tokenizeMcpToolSearchText(""), []);
});

test("mcpToolQueryTerms de-duplicates query tokens in first-seen order", () => {
  assert.deepEqual(mcpToolQueryTerms("memory_get"), ["memory", "get"]);
  assert.deepEqual(mcpToolQueryTerms("memory memory get"), ["memory", "get"]);
  assert.deepEqual(mcpToolQueryTerms("   "), []);
});

test("buildMcpToolSearchIndex computes document frequencies and IDF per term", () => {
  const index = buildMcpToolSearchIndex(FIXTURE_TOOLS);
  assert.equal(index.documents.length, 3);
  assert.equal(index.documentFrequency.get("memory"), 2, "memory appears in two tool documents");
  assert.equal(index.documentFrequency.get("graph"), 1);
  assert.equal(index.documentIndexByName.get("remnic_graph_status"), 2);
  const idfGraph = index.inverseDocumentFrequency.get("graph") ?? 0;
  const idfMemory = index.inverseDocumentFrequency.get("memory") ?? 0;
  assert.ok(idfGraph > idfMemory, "a rarer term carries a higher IDF");
});

test("getMcpToolSearchIndex caches by catalogue array identity", () => {
  const tools = [tool("remnic_alpha", "Alpha tool.")];
  const first = getMcpToolSearchIndex(tools);
  assert.equal(getMcpToolSearchIndex(tools), first, "same array reuses its index");
  const other = getMcpToolSearchIndex([tool("remnic_alpha", "Alpha tool.")]);
  assert.notEqual(other, first, "a new catalogue array builds a new index");
});

test("scoreMcpToolDocument is IDF-weighted over the document's term bag", () => {
  const index = buildMcpToolSearchIndex(FIXTURE_TOOLS);
  const graphTerms = mcpToolQueryTerms("graph");
  assert.ok(scoreMcpToolDocument(index, 2, graphTerms) > 0);
  assert.equal(scoreMcpToolDocument(index, 0, graphTerms), 0, "absent term scores zero");
  assert.equal(scoreMcpToolDocument(index, 2, []), 0);
  assert.ok(
    scoreMcpToolDocument(index, 2, graphTerms) > scoreMcpToolDocument(index, 0, mcpToolQueryTerms("memory")),
    "a unique term outranks one shared by half the catalogue"
  );
});

test("documentContainsQuery reads the precomputed lowercase haystacks", () => {
  const index = buildMcpToolSearchIndex(FIXTURE_TOOLS);
  const memoryGet = index.documents[0];
  assert.equal(documentContainsQuery(memoryGet, "memory_get"), true);
  assert.equal(documentContainsQuery(memoryGet, "fetch one memory"), true, "description matches too");
  assert.equal(documentContainsQuery(memoryGet, "graph"), false);
});

test("documentMatchesAllQueryTerms requires every query term (AND)", () => {
  const index = buildMcpToolSearchIndex(FIXTURE_TOOLS);
  const graphStatus = index.documents[2];
  assert.equal(documentMatchesAllQueryTerms(graphStatus, mcpToolQueryTerms("graph status")), true);
  assert.equal(documentMatchesAllQueryTerms(graphStatus, mcpToolQueryTerms("graph memory")), false);
  assert.equal(documentMatchesAllQueryTerms(graphStatus, []), false);
});
