/**
 * Cached TF-IDF search index over the MCP tool catalogue (`tools_discover`).
 *
 * `tools_discover` is answered on the MCP transport for every discovery
 * request. `buildMcpToolsDiscoverResult` used to lowercase every tool name
 * and description on each call and run a plain substring test. This module
 * precomputes, once per catalogue (cached through a WeakMap keyed by the
 * tool-array identity), the lowercase haystacks, per-document term
 * frequencies, document frequencies and inverse document frequencies, so a
 * query scores documents without re-tokenising the catalogue.
 *
 * Everything here is deterministic (ties break by name) and allocation-light
 * so a lookup stays well inside the sub-second recall budget; see
 * mcp-tool-search-bench.ts for the measured latency.
 */

import { toolNameSuffix } from "./access-mcp-tool-names.js";
import type { McpTool } from "./access-mcp.js";

/** Shortest token the index keeps. */
export const MCP_TOOL_SEARCH_MIN_TERM_LENGTH = 2;

/** Runs of Latin letters/digits — `memory_get` and `remnic.tools_discover` both split on these boundaries. */
const TERM_PATTERN = /[a-z0-9]+/g;

/** One indexed tool: its canonical name, pre-lowercased haystacks, and term counts. */
export interface McpToolSearchDocument {
  readonly tool: McpTool;
  readonly name: string;
  readonly suffix: string;
  readonly nameLower: string;
  readonly descriptionLower: string;
  readonly termFrequency: ReadonlyMap<string, number>;
}

/** Immutable per-catalogue index. Build with `buildMcpToolSearchIndex`, reuse through `getMcpToolSearchIndex`. */
export interface McpToolSearchIndex {
  readonly documents: readonly McpToolSearchDocument[];
  readonly documentFrequency: ReadonlyMap<string, number>;
  readonly inverseDocumentFrequency: ReadonlyMap<string, number>;
  readonly documentIndexByName: ReadonlyMap<string, number>;
}

/** Split text into lowercase alphanumeric tokens at least `MCP_TOOL_SEARCH_MIN_TERM_LENGTH` long. */
export function tokenizeMcpToolSearchText(text: string): string[] {
  const lower = text.toLowerCase();
  TERM_PATTERN.lastIndex = 0;
  const tokens: string[] = [];
  for (let match = TERM_PATTERN.exec(lower); match !== null; match = TERM_PATTERN.exec(lower)) {
    const token = match[0];
    if (token.length >= MCP_TOOL_SEARCH_MIN_TERM_LENGTH) tokens.push(token);
  }
  return tokens;
}

/** Distinct query terms, in first-seen order. */
export function mcpToolQueryTerms(query: string): string[] {
  const tokens = tokenizeMcpToolSearchText(query);
  if (tokens.length <= 1) return tokens;
  return [...new Set(tokens)];
}

/**
 * Build the TF-IDF index for a catalogue of MCP tools. Documents are the
 * tools in array order; tokens come from the tool's suffix (so the shared
 * `remnic_` prefix cannot outrank a real name term) and its description.
 */
export function buildMcpToolSearchIndex(tools: readonly McpTool[]): McpToolSearchIndex {
  const documents: McpToolSearchDocument[] = [];
  const documentIndexByName = new Map<string, number>();
  const documentFrequency = new Map<string, number>();
  const inverseDocumentFrequency = new Map<string, number>();
  const totalDocuments = tools.length;

  for (const tool of tools) {
    const suffix = toolNameSuffix(tool.name) ?? tool.name;
    const nameLower = tool.name.toLowerCase();
    const descriptionLower = tool.description.toLowerCase();
    const termFrequency = new Map<string, number>();
    for (const token of tokenizeMcpToolSearchText(suffix)) {
      termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1);
    }
    for (const token of tokenizeMcpToolSearchText(tool.description)) {
      termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1);
    }

    const documentIndex = documents.length;
    documents.push({ tool, name: tool.name, suffix, nameLower, descriptionLower, termFrequency });
    documentIndexByName.set(tool.name, documentIndex);

    for (const term of termFrequency.keys()) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }

  for (const [term, frequency] of documentFrequency) {
    inverseDocumentFrequency.set(term, Math.log(totalDocuments / frequency));
  }

  return { documents, documentFrequency, inverseDocumentFrequency, documentIndexByName };
}

const indexCache = new WeakMap<readonly McpTool[], McpToolSearchIndex>();

/** Cached `buildMcpToolSearchIndex`: the same catalogue array reuses its index across queries. */
export function getMcpToolSearchIndex(tools: readonly McpTool[]): McpToolSearchIndex {
  const cached = indexCache.get(tools);
  if (cached !== undefined) return cached;
  const built = buildMcpToolSearchIndex(tools);
  indexCache.set(tools, built);
  return built;
}

/**
 * TF-IDF score of one indexed document against distinct query terms
 * (`mcpToolQueryTerms`). Sublinear term frequency (`1 + ln(tf)`) keeps a term
 * repeated in a long description from swamping a name match; terms that
 * appear in every tool carry an IDF of zero.
 */
export function scoreMcpToolDocument(
  index: McpToolSearchIndex,
  documentIndex: number,
  queryTerms: readonly string[]
): number {
  const document = index.documents[documentIndex];
  if (document === undefined) return 0;
  let score = 0;
  for (const term of queryTerms) {
    const frequency = document.termFrequency.get(term);
    if (frequency === undefined) continue;
    score += (1 + Math.log(frequency)) * (index.inverseDocumentFrequency.get(term) ?? 0);
  }
  return score;
}

/** Whether the document's name or description contains the lowercased query string verbatim. */
export function documentContainsQuery(document: McpToolSearchDocument, queryLower: string): boolean {
  return document.nameLower.includes(queryLower) || document.descriptionLower.includes(queryLower);
}

/** Whether the document's term bag contains every distinct query term (AND semantics). */
export function documentMatchesAllQueryTerms(document: McpToolSearchDocument, queryTerms: readonly string[]): boolean {
  if (queryTerms.length === 0) return false;
  for (const term of queryTerms) {
    if (!document.termFrequency.has(term)) return false;
  }
  return true;
}
