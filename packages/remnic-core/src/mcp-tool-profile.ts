/**
 * MCP tool-surface profiles (Workbook #204 / minimal tool surface).
 *
 * `full` (default) advertises every registered tool — the historical
 * surface. `core` advertises only the orthogonal core verbs plus the
 * `tools_discover` meta-tool, which returns the hidden tools so agents can
 * progressively discover admin/rare operations without paying the full
 * `tools/list` cost up front. Hidden tools remain callable under both
 * naming forms, matching the `emitLegacyTools` precedent: the profile
 * shapes the advertised surface, it does not change dispatch or the
 * token-capability / namespace gates.
 */

import { z } from "zod";
import { CANONICAL_MCP_PREFIX, toLegacyToolName, toolNameSuffix } from "./access-mcp-tool-names.js";
import { capabilityAllowsOp, type TokenCapabilities } from "./access-token-capabilities.js";
import { compareDeterministicStrings } from "./deterministic-order.js";
import {
  type McpToolSearchDocument,
  type McpToolSearchIndex,
  documentContainsQuery,
  documentMatchesAllQueryTerms,
  getMcpToolSearchIndex,
  mcpToolQueryTerms,
  scoreMcpToolDocument,
} from "./mcp-tool-search-index.js";
import type { McpTool } from "./access-mcp.js";

export type McpToolProfile = "full" | "core";

export const MCP_TOOL_PROFILES: readonly McpToolProfile[] = ["full", "core"];

/**
 * Canonical suffixes advertised under the `core` profile. The ten verbs map
 * to the orthogonal memory operations; `tools_discover` is the
 * progressive-discovery meta-tool and is always part of the core surface.
 */
export const MCP_CORE_TOOL_SUFFIXES: ReadonlySet<string> = new Set([
  "recall",
  "memory_store",
  "memory_search",
  "observe",
  "entity_get",
  "memory_timeline",
  "memory_feedback",
  "work_board",
  "briefing",
  "status",
  "tools_discover",
]);

/**
 * Wire contract for `tools_discover` arguments. The MCP transport parses
 * args through this schema before dispatch (SEP-1303: a non-string `query`
 * is a validation failure, surfaced as `isError: true`). `null` is accepted
 * for the MCP null-for-absent idiom and normalized to absent by callers.
 */
export const mcpToolsDiscoverArgsSchema = z.object({ query: z.string().nullish() }).strict();

/** Spellings `resolveMcpToolProfile` accepts: the JSON scalars a config file or CLI flag can carry, plus absent. */
export type McpToolProfileInput = string | number | boolean | null | undefined;

/**
 * Resolve the configured profile. Unknown spellings fail loudly (rule 51)
 * rather than silently reverting to `full` — a typo'd `core` must not
 * quietly expose the full surface. Accepts the JSON scalar spellings a
 * config file or CLI flag can carry; every runtime value is normalized
 * through `String()` so non-string input fails loudly instead of crashing.
 */
export function resolveMcpToolProfile(value: McpToolProfileInput): McpToolProfile {
  if (value === undefined || value === null || value === "") return "full";
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "full") return "full";
  if (normalized === "core") return "core";
  throw new Error(`mcpToolProfile expects "full" or "core"; got ${JSON.stringify(value)}`);
}

/**
 * Merge the CLI `--profile` flag over the resolved config value, then apply
 * the same fail-loud resolution — a bad spelling in either place throws at
 * startup rather than silently serving the wrong surface (rule 51).
 */
export function resolveMcpToolProfileOption(
  cliValue: McpToolProfileInput | undefined,
  configured: McpToolProfile | undefined,
): McpToolProfile {
  return resolveMcpToolProfile(cliValue ?? configured);
}

/** Whether a tool name (any supported prefix) is inside the core profile. */
export function isMcpCoreProfileToolName(name: string): boolean {
  const suffix = toolNameSuffix(name);
  return suffix !== null && MCP_CORE_TOOL_SUFFIXES.has(suffix);
}

/**
 * The `tools/list` candidate set for a profile, BEFORE token-capability
 * filtering is applied by the caller (capability filtering always runs on
 * top, exactly as before the profile existed).
 */
export function filterMcpToolsForProfile<T extends { name: string }>(
  tools: readonly T[],
  profile: McpToolProfile
): T[] {
  if (profile === "full") return [...tools];
  return tools.filter((tool) => isMcpCoreProfileToolName(tool.name));
}

/** Tools the token's ops allow-list permits, mirroring the `tools/list` gate. */
export function capabilityFilteredMcpTools<T extends { name: string }>(
  tools: readonly T[],
  caps: TokenCapabilities | null | undefined,
  migratedOperations: Readonly<Record<string, string>>
): T[] {
  if (caps?.ops === undefined) return [...tools];
  return tools.filter((tool) => capabilityAllowsOp(caps, migratedOperations[toLegacyToolName(tool.name)] ?? ""));
}

/**
 * The exact set `tools/list` advertises for a caller: capability-filtered
 * first (issue #1850), then profile-filtered (Workbook #204).
 */
export function advertisedMcpTools<T extends { name: string }>(
  tools: readonly T[],
  caps: TokenCapabilities | null | undefined,
  migratedOperations: Readonly<Record<string, string>>,
  profile: McpToolProfile
): T[] {
  return filterMcpToolsForProfile(capabilityFilteredMcpTools(tools, caps, migratedOperations), profile);
}

/** One hidden tool surfaced by `tools_discover`, emitted under its canonical name. */
export interface McpDiscoveredTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: McpTool["inputSchema"];
}

/** `tools_discover` payload: hidden-but-callable tools plus counts for the caller. */
export interface McpToolsDiscoverResult {
  readonly profile: McpToolProfile;
  readonly hiddenToolCount: number;
  readonly tools: readonly McpDiscoveredTool[];
  readonly note: string;
}

/**
 * Order candidate document indexes by TF-IDF relevance against the query
 * (highest first). Ties keep the historical alphabetical order so repeated
 * queries stay deterministic.
 */
function rankCandidatesByQuery(
  index: McpToolSearchIndex,
  queryTerms: readonly string[],
  documentIndexes: readonly number[]
): number[] {
  const scored = documentIndexes.map((documentIndex) => ({
    documentIndex,
    name: index.documents[documentIndex].name,
    score: scoreMcpToolDocument(index, documentIndex, queryTerms),
  }));
  scored.sort((left, right) => right.score - left.score || compareDeterministicStrings(left.name, right.name));
  return scored.map((entry) => entry.documentIndex);
}

/**
 * Build the `tools_discover` result: the registered tools that are callable
 * under the caller's token capabilities but NOT in the currently advertised
 * set (profile-hidden), emitted once under their canonical `remnic_*` name.
 * Capability-denied tools are never revealed — a scoped token cannot
 * enumerate operations its ops allow-list excludes.
 *
 * Lookups run through the cached TF-IDF index (`mcp-tool-search-index.ts`):
 * a query keeps the historical substring filter, ranks its matches by
 * relevance, and — when the substring misses — falls back to token matches
 * that contain every query term.
 */
export function buildMcpToolsDiscoverResult(input: {
  profile: McpToolProfile;
  callableTools: readonly McpTool[];
  advertisedTools: readonly { name: string }[];
  query?: string;
  /** Prebuilt catalogue index shared by `discoverMcpTools`; omitted callers get a cached index over `callableTools`. */
  searchIndex?: McpToolSearchIndex;
}): McpToolsDiscoverResult {
  const advertisedSuffixes = new Set<string>();
  for (const tool of input.advertisedTools) {
    const suffix = toolNameSuffix(tool.name);
    if (suffix !== null) advertisedSuffixes.add(suffix);
  }
  const index = input.searchIndex ?? getMcpToolSearchIndex(input.callableTools);
  const query = input.query?.trim().toLowerCase() ?? "";
  const seenSuffixes = new Set<string>();
  const candidates: number[] = [];
  for (const tool of input.callableTools) {
    // Canonical entries only — legacy `engram.*` aliases dispatch to the same
    // operation and would double-list every tool.
    if (!tool.name.startsWith(CANONICAL_MCP_PREFIX)) continue;
    const documentIndex = index.documentIndexByName.get(tool.name);
    if (documentIndex === undefined) continue;
    const suffix = index.documents[documentIndex].suffix;
    if (advertisedSuffixes.has(suffix) || seenSuffixes.has(suffix)) continue;
    seenSuffixes.add(suffix);
    candidates.push(documentIndex);
  }

  let ordered: number[];
  if (query.length === 0) {
    ordered = [...candidates].sort((left, right) =>
      compareDeterministicStrings(index.documents[left].name, index.documents[right].name)
    );
  } else {
    const queryTerms = mcpToolQueryTerms(query);
    const substringMatches = candidates.filter((documentIndex) =>
      documentContainsQuery(index.documents[documentIndex], query)
    );
    if (substringMatches.length > 0) {
      ordered = rankCandidatesByQuery(index, queryTerms, substringMatches);
    } else {
      const tokenMatches = candidates.filter((documentIndex) =>
        documentMatchesAllQueryTerms(index.documents[documentIndex], queryTerms)
      );
      ordered = rankCandidatesByQuery(index, queryTerms, tokenMatches);
    }
  }

  const tools: McpDiscoveredTool[] = ordered.map((documentIndex) => {
    const document = index.documents[documentIndex];
    return {
      name: document.name,
      description: document.tool.description,
      inputSchema: document.tool.inputSchema,
    };
  });
  return {
    profile: input.profile,
    hiddenToolCount: tools.length,
    tools,
    note:
      tools.length === 0
        ? "No additional tools are hidden by the active profile or token capabilities."
        : "These tools are callable by name even though tools/list does not advertise them. Legacy engram.* aliases also work when emitLegacyTools is enabled.",
  };
}

/**
 * `tools_discover` entry point used by the MCP transport: capability-filter
 * the registered tools, subtract the advertised set, and return the hidden
 * remainder with schemas.
 */
export function discoverMcpTools(
  tools: readonly McpTool[],
  caps: TokenCapabilities | null | undefined,
  migratedOperations: Readonly<Record<string, string>>,
  profile: McpToolProfile,
  query?: string
): McpToolsDiscoverResult {
  // Capability-filter once and derive the advertised set from that same list —
  // `advertisedMcpTools` would repeat the capability pass over the catalogue.
  const callable = capabilityFilteredMcpTools(tools, caps, migratedOperations);
  const advertised = filterMcpToolsForProfile(callable, profile);
  return buildMcpToolsDiscoverResult({
    profile,
    callableTools: callable,
    advertisedTools: advertised,
    query,
    searchIndex: getMcpToolSearchIndex(tools),
  });
}

/**
 * Tool definitions added by the core surface (Workbook #204): the `status`
 * verb (service state snapshot via the `console_state` operation) and the
 * `tools_discover` progressive-discovery meta-tool. Defined as `engram.*`
 * names so `withToolAliases` emits the canonical `remnic_*` form (and legacy
 * alias when enabled), exactly like the inline definitions in access-mcp.ts.
 */
export const CORE_SURFACE_MCP_TOOLS: readonly McpTool[] = [
  {
    name: "engram.status",
    description:
      "Report the Remnic service state snapshot for a namespace: storage, search backend, queues, and degradation flags. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        namespace: { type: "string", description: "Optional namespace to scope the state snapshot." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "engram.tools_discover",
    description:
      "Progressive tool discovery (core profile): list the registered MCP tools that tools/list does not currently advertise — hidden by the active tool profile — with their input schemas. Call a discovered tool by its canonical remnic_* name (engram.* aliases also work when legacy tools are enabled).",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional case-insensitive substring filter on tool name or description.",
        },
      },
      additionalProperties: false,
    },
  },
];

/**
 * Dispatch-map fragment for the core-surface tools (Workbook #204). Kept out
 * of `MCP_MIGRATED_OPERATIONS` in access-mcp.ts so that literal stays
 * byte-identical for the surface-catalog test's static extraction; the
 * transport merges it via `MCP_ALL_MIGRATED_OPERATIONS` at every lookup.
 * `as const` preserves the literal operation names for `OperationName`.
 */
export const CORE_SURFACE_MIGRATED_OPERATIONS = {
  "engram.status": "console_state",
  "engram.tools_discover": "tools_discover",
} as const;
