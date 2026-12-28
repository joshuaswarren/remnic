/**
 * Workbook #204 — MCP tool-surface profiles (`full` / `core`) and the
 * `tools_discover` progressive-discovery meta-tool. All fixtures synthetic.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { EngramMcpServer } from "./access-mcp.js";
import type { EngramAccessService } from "./access-service.js";
import { tokenCapabilityStore } from "./access-token-capabilities.js";
import {
  CORE_SURFACE_MCP_TOOLS,
  MCP_CORE_TOOL_SUFFIXES,
  advertisedMcpTools,
  buildMcpToolsDiscoverResult,
  capabilityFilteredMcpTools,
  discoverMcpTools,
  filterMcpToolsForProfile,
  isMcpCoreProfileToolName,
  resolveMcpToolProfile,
  resolveMcpToolProfileConfig,
  resolveMcpToolProfileOption,
  type McpToolsDiscoverResult,
} from "./mcp-tool-profile.js";

const CORE_VERBS = [
  "recall",
  "memory_store",
  "memory_search",
  "memory_get",
  "memory_expand",
  "memory_find",
  "memory_ls",
  "observe",
  "entity_get",
  "memory_timeline",
  "memory_feedback",
  "work_board",
  "work_project",
  "work_task",
  "briefing",
  "status",
];

// ── resolveMcpToolProfile ──────────────────────────────────────────────────

test("resolveMcpToolProfile defaults to core and accepts full case-insensitively", () => {
  assert.equal(resolveMcpToolProfile(undefined), "core");
  assert.equal(resolveMcpToolProfile(null), "core");
  assert.equal(resolveMcpToolProfile(""), "core");
  assert.equal(resolveMcpToolProfile("core"), "core");
  assert.equal(resolveMcpToolProfile(" CORE "), "core");
  assert.equal(resolveMcpToolProfile("Full"), "full");
});

test("resolveMcpToolProfile fails loudly on unknown values (rule 51)", () => {
  assert.throws(() => resolveMcpToolProfile("minimal"), /mcpToolProfile expects/);
  assert.throws(() => resolveMcpToolProfile(42), /mcpToolProfile expects/);
  assert.throws(() => resolveMcpToolProfile(true), /mcpToolProfile expects/);
});

// ── suffix classification ──────────────────────────────────────────────────

test("isMcpCoreProfileToolName covers every naming form", () => {
  for (const verb of [...CORE_VERBS, "tools_discover"]) {
    assert.equal(isMcpCoreProfileToolName(`remnic_${verb}`), true, `remnic_${verb}`);
    assert.equal(isMcpCoreProfileToolName(`engram.${verb}`), true, `engram.${verb}`);
    assert.equal(isMcpCoreProfileToolName(`remnic.${verb}`), true, `remnic.${verb}`);
  }
  for (const hidden of ["memory_tree", "console_state", "dreams_status", "memory_correct_plan"]) {
    assert.equal(isMcpCoreProfileToolName(`remnic_${hidden}`), false, `remnic_${hidden}`);
    assert.equal(isMcpCoreProfileToolName(`engram.${hidden}`), false, `engram.${hidden}`);
  }
});

test("core profile advertises exactly 16 high-frequency verbs plus tools_discover", () => {
  assert.deepEqual([...MCP_CORE_TOOL_SUFFIXES].sort(), [...CORE_VERBS, "tools_discover"].sort());
  assert.equal(MCP_CORE_TOOL_SUFFIXES.size, 17);
});

test("profile config and CLI overrides preserve precedence", () => {
  assert.equal(resolveMcpToolProfileConfig(undefined, undefined, undefined), "core");
  assert.equal(resolveMcpToolProfileConfig(undefined, undefined, "full"), "full");
  assert.equal(resolveMcpToolProfileConfig("core", undefined, "full"), "core");
  assert.equal(resolveMcpToolProfileConfig("core", {}, "full"), "full", "schema default does not mask env");
  assert.equal(
    resolveMcpToolProfileConfig("core", { mcpToolProfile: "core" }, "full"),
    "core",
    "explicit raw config wins over env",
  );
  assert.equal(resolveMcpToolProfileOption(undefined, "full"), "full");
  assert.equal(resolveMcpToolProfileOption("full", "core"), "full");
});

// ── pure filter/builder helpers ────────────────────────────────────────────

const FAKE_TOOLS = [
  { name: "remnic_recall", description: "Recall memories", inputSchema: { type: "object" } },
  { name: "engram.recall", description: "Recall memories", inputSchema: { type: "object" } },
  { name: "remnic_memory_tree", description: "Show the memory tree", inputSchema: { type: "object" } },
  { name: "engram.memory_tree", description: "Show the memory tree", inputSchema: { type: "object" } },
  { name: "remnic_status", description: "Service state", inputSchema: { type: "object" } },
];

test("filterMcpToolsForProfile keeps core-suffix tools in both naming forms", () => {
  const full = filterMcpToolsForProfile(FAKE_TOOLS, "full");
  assert.equal(full.length, FAKE_TOOLS.length, "full profile is a pass-through");
  const core = filterMcpToolsForProfile(FAKE_TOOLS, "core");
  assert.deepEqual(core.map((t) => t.name).sort(), ["engram.recall", "remnic_recall", "remnic_status"]);
});

test("capabilityFilteredMcpTools mirrors the tools/list ops gate", () => {
  const migrated = { "engram.recall": "recall", "engram.memory_tree": "memory_tree" };
  const unrestricted = capabilityFilteredMcpTools(FAKE_TOOLS, undefined, migrated);
  assert.equal(unrestricted.length, FAKE_TOOLS.length);
  const scoped = capabilityFilteredMcpTools(FAKE_TOOLS, { version: 1, ops: ["recall"] }, migrated);
  assert.deepEqual(scoped.map((t) => t.name).sort(), ["engram.recall", "remnic_recall"]);
  const denyAll = capabilityFilteredMcpTools(FAKE_TOOLS, { version: 1, ops: [] }, migrated);
  assert.equal(denyAll.length, 0);
});

test("buildMcpToolsDiscoverResult lists hidden callable tools once, canonical names only", () => {
  const result = buildMcpToolsDiscoverResult({
    profile: "core",
    callableTools: FAKE_TOOLS,
    advertisedTools: [{ name: "remnic_recall" }, { name: "engram.recall" }, { name: "remnic_status" }],
  });
  const tools = result.tools;
  assert.equal(result.hiddenToolCount, 1);
  assert.equal(tools[0]?.name, "remnic_memory_tree", "canonical form only, no engram.* duplicate");
  assert.ok(Object.keys(tools[0]?.inputSchema ?? {}).length > 0, "input schema carried through");
});

test("buildMcpToolsDiscoverResult honors the query filter and empty case", () => {
  const advertisedTools = [{ name: "remnic_recall" }, { name: "engram.recall" }, { name: "remnic_status" }];
  const filtered = buildMcpToolsDiscoverResult({
    profile: "core",
    callableTools: FAKE_TOOLS,
    advertisedTools,
    query: "MEMORY_TREE",
  });
  assert.equal(filtered.hiddenToolCount, 1);
  const missed = buildMcpToolsDiscoverResult({
    profile: "core",
    callableTools: FAKE_TOOLS,
    advertisedTools,
    query: "nonexistent-verb",
  });
  assert.equal(missed.hiddenToolCount, 0);
  assert.match(String(missed.note), /No additional tools/);
});

test("discoverMcpTools never reveals capability-denied tools", () => {
  const migrated = { "engram.recall": "recall", "engram.memory_tree": "memory_tree" };
  const result = discoverMcpTools(FAKE_TOOLS, { version: 1, ops: ["recall"] }, migrated, "core");
  assert.equal(result.hiddenToolCount, 0, "memory_tree is callable-filtered out, not discoverable");
  const wider = discoverMcpTools(FAKE_TOOLS, { version: 1, ops: ["recall", "memory_tree"] }, migrated, "core");
  assert.equal(wider.hiddenToolCount, 1, "a token allowed memory_tree can discover it under core");
});

// ── advertisedMcpTools composition ─────────────────────────────────────────

test("advertisedMcpTools applies capability filter before profile filter", () => {
  const migrated = { "engram.recall": "recall", "engram.memory_tree": "memory_tree" };
  const names = advertisedMcpTools(FAKE_TOOLS, { version: 1, ops: ["recall", "memory_tree"] }, migrated, "core").map(
    (t) => t.name
  );
  assert.deepEqual(names.sort(), ["engram.recall", "remnic_recall"]);
});

// ── EngramMcpServer integration ────────────────────────────────────────────

function makeService(overrides: Partial<EngramAccessService> = {}): EngramAccessService {
  const stub = {
    briefingEnabled: true,
    consoleState: async () => ({ snapshot: "synthetic" }),
    memoryGet: async () => ({ found: false, namespace: "default" }),
    memorySearch: async () => ({ results: [] }),
    briefing: async () => ({ markdown: "", json: {}, sections: {}, window: {} }),
    ...overrides,
  };
  // SAFETY: tests exercise only the stubbed members; every other method on the
  // wide service interface is unreachable in these tests.
  return stub as EngramAccessService;
}

/** The JSON-RPC reply envelope `handleRequest` resolves to. */
type McpReply = Awaited<ReturnType<EngramMcpServer["handleRequest"]>>;

/** `result` fields the tests read off a reply. */
interface McpReplyResult {
  tools?: Array<{ name: string }>;
  content?: Array<{ text?: string }>;
  isError?: boolean;
}

function replyResult(response: McpReply): McpReplyResult | undefined {
  // SAFETY: JSON-RPC replies carry a `result` object; tests read only the fields declared on McpReplyResult.
  return (response as { result?: McpReplyResult } | null)?.result;
}

function toolNames(response: McpReply): string[] {
  return (replyResult(response)?.tools ?? []).map((t) => t.name);
}

function isError(response: McpReply): boolean | undefined {
  return replyResult(response)?.isError;
}

function parseToolPayload<T>(response: McpReply): T {
  // SAFETY: `result.content[0].text` is the JSON-serialized operation payload;
  // each call site fixes T to the concrete shape it asserts.
  return JSON.parse(replyResult(response)?.content?.[0]?.text ?? "{}") as T;
}

const TOOLS_LIST = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

function toolCall(name: string, args: Record<string, string | number | boolean | null> = {}) {
  return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
}

test("tools/list under profile=core advertises only the core verbs (canonical only)", async () => {
  const server = new EngramMcpServer(makeService(), { emitLegacyTools: false, toolProfile: "core" });
  const names = toolNames(await server.handleRequest(TOOLS_LIST));
  const expected = new Set([...CORE_VERBS, "tools_discover"].map((v) => `remnic_${v}`));
  assert.deepEqual(new Set(names), expected);
  assert.equal(names.length, 17, "canonical core surface contains exactly 17 tools");
  assert.ok(!names.includes("remnic_memory_tree"), "admin/rare tools hidden");
  assert.ok(!names.includes("remnic_console_state"), "console_state stays hidden behind status");
});

test("tools/list defaults to core and full remains an explicit opt-in", async () => {
  const defaultServer = new EngramMcpServer(makeService(), { emitLegacyTools: false });
  const full = new EngramMcpServer(makeService(), { emitLegacyTools: false, toolProfile: "full" });
  const defaultNames = toolNames(await defaultServer.handleRequest(TOOLS_LIST));
  const fullNames = toolNames(await full.handleRequest(TOOLS_LIST));
  assert.equal(defaultNames.length, 17);
  assert.ok(fullNames.length > defaultNames.length + 50, "full surface is much larger than core");
  assert.ok(fullNames.includes("remnic_memory_tree"));
  assert.ok(fullNames.includes("remnic_console_state"));
});

test("core profile: hidden tools stay callable by name (advertising-only profile)", async () => {
  const server = new EngramMcpServer(makeService(), { emitLegacyTools: false, toolProfile: "core" });
  const res = await server.handleRequest(toolCall("remnic_console_state"));
  assert.notEqual(isError(res), true, "profile-hidden tool still dispatches");
  const legacy = await server.handleRequest(toolCall("engram.console_state"));
  assert.notEqual(isError(legacy), true, "legacy alias of hidden tool also dispatches");
});

test("tools_discover returns profile-hidden tools with schemas; query filters", async () => {
  const server = new EngramMcpServer(makeService(), { emitLegacyTools: false, toolProfile: "core" });
  const res = await server.handleRequest(toolCall("remnic_tools_discover"));
  assert.notEqual(isError(res), true);
  const payload = parseToolPayload<McpToolsDiscoverResult>(res);
  assert.equal(payload.profile, "core");
  assert.ok(payload.hiddenToolCount > 50, "the ~100 hidden tools are discoverable");
  assert.ok(
    payload.tools.every((t) => t.name.startsWith("remnic_")),
    "canonical names only"
  );
  assert.ok(
    payload.tools.every((t) => Object.keys(t.inputSchema).length > 0),
    "schemas included"
  );
  assert.ok(payload.tools.some((t) => t.name === "remnic_console_state"));
  assert.ok(!payload.tools.some((t) => t.name === "remnic_recall"), "advertised tools are not 'hidden'");

  const filtered = await server.handleRequest(toolCall("remnic_tools_discover", { query: "console_state" }));
  const fp = parseToolPayload<McpToolsDiscoverResult>(filtered);
  assert.equal(fp.hiddenToolCount, 1);
  assert.equal(fp.tools[0]?.name, "remnic_console_state");
});

test("tools_discover under full profile reports nothing hidden", async () => {
  const server = new EngramMcpServer(makeService(), { emitLegacyTools: false, toolProfile: "full" });
  const res = await server.handleRequest(toolCall("remnic_tools_discover"));
  const payload = parseToolPayload<McpToolsDiscoverResult>(res);
  assert.equal(payload.profile, "full");
  assert.equal(payload.hiddenToolCount, 0);
});

test("tools_discover respects token ops scope — denied ops are not discoverable", async () => {
  const server = new EngramMcpServer(makeService(), { emitLegacyTools: false, toolProfile: "core" });
  const names = await tokenCapabilityStore.run({ version: 1, ops: ["recall", "tools_discover"] }, async () =>
    toolNames(await server.handleRequest(TOOLS_LIST))
  );
  assert.deepEqual(names.sort(), ["remnic_recall", "remnic_tools_discover"]);

  const denied = await tokenCapabilityStore.run({ version: 1, ops: ["recall"] }, async () =>
    server.handleRequest(toolCall("remnic_tools_discover"))
  );
  assert.equal(isError(denied), true, "ops-scoped token without tools_discover is refused (SEP-1303)");

  const scoped = await tokenCapabilityStore.run(
    { version: 1, ops: ["recall", "tools_discover", "console_state"] },
    async () => parseToolPayload<McpToolsDiscoverResult>(await server.handleRequest(toolCall("remnic_tools_discover")))
  );
  assert.deepEqual(
    scoped.tools.map((t) => t.name),
    ["remnic_console_state"],
    "only the ops-permitted hidden tool is discoverable"
  );
});

// ── SEP-1303: isError:true on validation failures ──────────────────────────

test("core verbs return isError:true on schema violations (SEP-1303)", async () => {
  const server = new EngramMcpServer(makeService(), { emitLegacyTools: false, toolProfile: "core" });
  const badStatus = await server.handleRequest(toolCall("remnic_status", { namespace: 123 }));
  assert.equal(isError(badStatus), true, "status rejects non-string namespace");
  const badDiscover = await server.handleRequest(toolCall("remnic_tools_discover", { query: 42 }));
  assert.equal(isError(badDiscover), true, "tools_discover rejects non-string query");
  const extraKey = await server.handleRequest(toolCall("remnic_tools_discover", { query: "recall", bogus: true }));
  assert.equal(isError(extraKey), true, "tools_discover .strict() rejects unknown keys");
  const badStore = await server.handleRequest(toolCall("remnic_memory_store", { content: 123, sessionKey: "s" }));
  assert.equal(isError(badStore), true, "memory_store rejects malformed content");
});

test("status verb dispatches to console_state and returns the snapshot", async () => {
  const server = new EngramMcpServer(makeService(), { emitLegacyTools: false, toolProfile: "core" });
  const res = await server.handleRequest(toolCall("remnic_status", { namespace: "default" }));
  assert.notEqual(isError(res), true);
  const payload = parseToolPayload<{ snapshot: string }>(res);
  assert.equal(payload.snapshot, "synthetic");
});

test("CORE_SURFACE_MCP_TOOLS defines status + tools_discover with closed schemas", () => {
  assert.deepEqual(
    CORE_SURFACE_MCP_TOOLS.map((t) => t.name),
    ["engram.status", "engram.tools_discover"]
  );
  for (const tool of CORE_SURFACE_MCP_TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
});

// ── TF-IDF ranked lookup (mcp-tool-search-index.ts) ───────────────────────

const DISCOVERY_TOOLS = [
  { name: "remnic_memory_get", description: "Fetch one memory by id.", inputSchema: { type: "object" } },
  { name: "remnic_memory_search", description: "Get memories via search.", inputSchema: { type: "object" } },
  { name: "remnic_dreams_status", description: "Dreams pipeline telemetry.", inputSchema: { type: "object" } },
  { name: "remnic_dreams_run", description: "Run a Dreams pipeline phase.", inputSchema: { type: "object" } },
  { name: "remnic_wearables_status", description: "Wearable device status.", inputSchema: { type: "object" } },
];

test("tools_discover keeps the substring filter when a substring matches", () => {
  // `memory_search` carries both tokens (memory, get) but not the substring:
  // the substring filter wins, so the token fallback cannot widen it.
  const result = buildMcpToolsDiscoverResult({
    profile: "core",
    callableTools: DISCOVERY_TOOLS,
    advertisedTools: [],
    query: "memory_get",
  });
  assert.deepEqual(
    result.tools.map((t) => t.name),
    ["remnic_memory_get"]
  );
});

test("tools_discover falls back to AND token matches when the substring misses", () => {
  const result = buildMcpToolsDiscoverResult({
    profile: "core",
    callableTools: DISCOVERY_TOOLS,
    advertisedTools: [],
    query: "dreams status",
  });
  assert.deepEqual(
    result.tools.map((t) => t.name),
    ["remnic_dreams_status"]
  );
});

test("tools_discover returns no match when a query token is absent everywhere", () => {
  const result = buildMcpToolsDiscoverResult({
    profile: "core",
    callableTools: DISCOVERY_TOOLS,
    advertisedTools: [],
    query: "dreams nonexistent",
  });
  assert.equal(result.hiddenToolCount, 0);
});

test("tools_discover ranks substring matches by TF-IDF relevance deterministically", () => {
  const first = buildMcpToolsDiscoverResult({
    profile: "core",
    callableTools: DISCOVERY_TOOLS,
    advertisedTools: [],
    query: "status",
  });
  const second = buildMcpToolsDiscoverResult({
    profile: "core",
    callableTools: DISCOVERY_TOOLS,
    advertisedTools: [],
    query: "status",
  });
  assert.deepEqual(
    first.tools.map((t) => t.name),
    second.tools.map((t) => t.name)
  );
  assert.deepEqual(
    new Set(first.tools.map((t) => t.name)),
    new Set(["remnic_dreams_status", "remnic_wearables_status"])
  );
  assert.equal(first.hiddenToolCount, 2);
});
