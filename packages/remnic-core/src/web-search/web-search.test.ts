import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { EngramMcpServer } from "../access-mcp.js";
import type { EngramAccessService } from "../access-service.js";
import { parseConfig } from "../config.js";
import { EnrichmentProviderRegistry } from "../enrichment/provider-registry.js";
import { runEnrichmentPipeline } from "../enrichment/pipeline.js";
import { defaultEnrichmentPipelineConfig } from "../enrichment/types.js";
import { WebSearchProvider } from "../enrichment/web-search-provider.js";
import { initLogger } from "../logger.js";

import { createExaBackend } from "./exa.js";
import { createWebSearchSnippetFn, enrichmentSnippetConfig, runWebSearch } from "./index.js";

const KEY = "exa-test-key-not-real";
const ON = { enabled: true, provider: "exa" } as const;

// SAFETY: tests own EXA_API_KEY for this file; nothing else in the process
// mutates it, so restoring this import-time value is always correct even when
// setKey is called twice in one test (hooks then restore the same original).
const ORIGINAL_KEY = process.env.EXA_API_KEY;
function setKey(t: TestContext, value: string | undefined): void {
  const restore = (next: string | undefined) => {
    if (next === undefined) delete process.env.EXA_API_KEY;
    else process.env.EXA_API_KEY = next;
  };
  restore(value);
  t.after(() => restore(ORIGINAL_KEY));
}

type FetchStub = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

type ExaReply = { results?: unknown[]; error?: string; tag?: string; nope?: boolean };
const json = (body: ExaReply, status = 200) => async () => new Response(JSON.stringify(body), { status });

test("Exa search sends the documented request and normalizes results", async (t) => {
  setKey(t, `  ${KEY}\n`);
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    json({
      results: [
        { url: "https://a.example/x", title: "A", highlights: ["one", "two"], publishedDate: "2026-01-02", author: "Ann" },
        { url: "https://b.example", title: null, text: "y".repeat(5000) },
        { url: "javascript:alert(1)", title: "not a web page" },
        { title: "no url" },
        null,
      ],
    }),
  );

  const response = await runWebSearch(ON, { query: "remnic", limit: 3, includeDomains: ["a.example"] });

  const [url, init] = fetchMock.mock.calls[0]?.arguments ?? [];
  assert.equal(url, "https://api.exa.ai/search");
  assert.equal(init?.method, "POST");
  assert.equal(init?.redirect, "error");
  assert.equal(new Headers(init?.headers).get("x-api-key"), KEY);
  assert.deepEqual(JSON.parse(String(init?.body)), {
    query: "remnic",
    type: "auto",
    numResults: 3,
    includeDomains: ["a.example"],
    contents: { highlights: true },
  });
  assert.deepEqual(response, {
    status: "ok",
    provider: "exa",
    results: [
      { url: "https://a.example/x", title: "A", snippet: "one … two", publishedDate: "2026-01-02", author: "Ann" },
      { url: "https://b.example", title: "", snippet: "y".repeat(1500) },
    ],
  });
});

test("Exa failures report a reason and never echo the key", async (t) => {
  setKey(t, KEY);
  const cases: Array<[FetchStub, RegExp]> = [
    [json({ error: `bad key ${KEY}`, tag: "INVALID_API_KEY" }, 401), /HTTP 401/],
    [
      async () => {
        throw new TypeError(`Headers.append: "${KEY}" is an invalid header value.`);
      },
      /request failed \(TypeError\)/,
    ],
    [async () => new Response("<html>", { status: 200 }), /unreadable response/],
    [json({ nope: true }), /unreadable response/],
  ];
  for (const [impl, reason] of cases) {
    t.mock.method(globalThis, "fetch", impl);
    const response = await runWebSearch(ON, { query: "q" });
    assert.equal(response.status, "error");
    assert.match(response.status === "error" ? response.message : "", reason);
    assert.ok(!JSON.stringify(response).includes(KEY));
    t.mock.restoreAll();
  }
});

test("Exa search gives up after its timeout and honors caller aborts", async (t) => {
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    throw new Error("expected an aborted signal");
  });
  const backend = createExaBackend(KEY);
  await assert.rejects(backend.search("q", { signal: AbortSignal.abort() }), /aborted/);

  const timeout = t.mock.method(AbortSignal, "timeout", () =>
    AbortSignal.abort(new DOMException("elapsed", "TimeoutError")),
  );
  await assert.rejects(backend.search("q", { timeoutMs: 5 }), /timed out after 5ms/);
  assert.deepEqual(timeout.mock.calls[0]?.arguments, [5]);
});

test("without EXA_API_KEY web search is disabled, says why, and logs once", async (t) => {
  setKey(t, undefined);
  const lines: string[] = [];
  const record = (line: string) => void lines.push(line);
  initLogger({ info: record, warn: record, error: record, debug: record });
  t.after(() => initLogger());
  const fetchMock = t.mock.method(globalThis, "fetch", json({ results: [] }));

  for (let call = 0; call < 2; call += 1) {
    assert.deepEqual(await runWebSearch(ON, { query: "q" }), {
      status: "disabled",
      message: "web search disabled: set EXA_API_KEY",
    });
  }

  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(lines.filter((line) => line.includes("set EXA_API_KEY")).length, 1);
});

test("webSearch.enabled=false disables search even with a key", async (t) => {
  setKey(t, KEY);
  const fetchMock = t.mock.method(globalThis, "fetch", json({ results: [] }));

  const response = await runWebSearch({ enabled: false, provider: "exa" }, { query: "q" });

  assert.deepEqual(response, { status: "disabled", message: "web search disabled: webSearch.enabled is false" });
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("parseConfig defaults web search to Exa and rejects unknown providers", () => {
  assert.deepEqual(parseConfig({}).webSearch, ON);
  assert.deepEqual(parseConfig({ webSearch: { enabled: "false" } }).webSearch, { enabled: false, provider: "exa" });
  assert.throws(() => parseConfig({ webSearch: { provider: "bing" } }), /webSearch\.provider must be one of: exa/);
  assert.throws(() => parseConfig({ webSearch: { provider: "" } }), /webSearch\.provider must be one of: exa/);
  assert.throws(() => parseConfig({ webSearch: "exa" }), /webSearch must be an object/);
  assert.throws(() => parseConfig({ webSearch: null }), /webSearch must be an object/);
  assert.throws(() => parseConfig({ webSearch: ["exa"] }), /webSearch must be an object/);
});

async function callWebSearchTool(args: { query: string }) {
  // SAFETY: web_search reads nothing from the service but configRef.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions
  const service = { configRef: parseConfig({}) } as unknown as EngramAccessService;
  const server = new EngramMcpServer(service);
  return await server.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "remnic.web_search", arguments: args },
  });
}

test("the MCP web_search tool returns Exa results, and the disabled message without a key", async (t) => {
  t.mock.method(globalThis, "fetch", json({ results: [{ url: "https://a.example", title: "A", highlights: ["hit"] }] }));
  setKey(t, KEY);
  assert.match(JSON.stringify(await callWebSearchTool({ query: "q" })), /https:\/\/a\.example/);

  setKey(t, undefined);
  const disabled = JSON.stringify(await callWebSearchTool({ query: "q" }));
  assert.match(disabled, /web search disabled: set EXA_API_KEY/);
  assert.doesNotMatch(disabled, /"isError":true/);

  assert.match(JSON.stringify(await callWebSearchTool({ query: "   " })), /"isError":true/);
});

test("enrichment uses Exa when configured and keeps the search-backend fallback otherwise", async (t) => {
  const local = async () => ["from local index"];
  t.mock.method(globalThis, "fetch", json({ results: [{ url: "https://a.example", title: "A", highlights: ["from exa"] }] }));

  setKey(t, KEY);
  assert.deepEqual(await createWebSearchSnippetFn(ON, local)?.("Acme company"), [
    { snippet: "from exa", url: "https://a.example" },
  ]);

  setKey(t, undefined);
  assert.equal(createWebSearchSnippetFn(ON, local), local);
  assert.equal(createWebSearchSnippetFn(ON, undefined), undefined);
});

test("enrichment web search is opt-in and off by default", () => {
  assert.equal(parseConfig({}).enrichmentWebSearchEnabled, false);
  assert.equal(parseConfig({ enrichmentWebSearchEnabled: "true" }).enrichmentWebSearchEnabled, true);
  assert.equal(parseConfig({ enrichmentWebSearchEnabled: "false" }).enrichmentWebSearchEnabled, false);
});

test("enrichment gates Exa behind enrichmentWebSearchEnabled", async (t) => {
  setKey(t, KEY);
  const fetchMock = t.mock.method(globalThis, "fetch", json({ results: [{ url: "https://a.example", title: "A", highlights: ["from exa"] }] }));
  const local = async () => ["from local index"];

  assert.equal(createWebSearchSnippetFn(enrichmentSnippetConfig(ON, false), local), local);
  assert.equal(fetchMock.mock.callCount(), 0);

  assert.deepEqual(await createWebSearchSnippetFn(enrichmentSnippetConfig(ON, true), local)?.("Acme company"), [
    { snippet: "from exa", url: "https://a.example" },
  ]);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("a failed provider lookup is reported on the enrichment result", async () => {
  const inputs = [{ name: "Acme", type: "company", knownFacts: [], importanceLevel: "normal" as const }];
  const failing = {
    id: "web-search",
    costTier: "cheap" as const,
    isAvailable: async () => true,
    enrich: async () => {
      throw new Error("exa down");
    },
  };
  const registry = new EnrichmentProviderRegistry();
  registry.register(failing);
  const config = {
    ...defaultEnrichmentPipelineConfig(),
    enabled: true,
    providers: [{ id: "web-search", enabled: true, costTier: "cheap" as const }],
    importanceThresholds: { critical: [], high: [], normal: ["web-search"], low: [] },
  };
  const results = await runEnrichmentPipeline(inputs, registry, config, { info() {}, warn() {}, error() {}, debug() {} });
  assert.equal(results.length, 1);
  assert.match(results[0]?.error ?? "", /exa down/);
});

test("enrichment config parsing keeps its defaults after moving out of config.ts", () => {
  const pick = (raw: { [key: string]: boolean | number | string }) => {
    const { enrichmentEnabled, enrichmentAutoOnCreate, enrichmentMaxCandidatesPerEntity } = parseConfig(raw);
    return [enrichmentEnabled, enrichmentAutoOnCreate, enrichmentMaxCandidatesPerEntity];
  };
  assert.deepEqual(pick({}), [false, false, 20]);
  assert.deepEqual(
    pick({ enrichmentEnabled: true, enrichmentAutoOnCreate: true, enrichmentMaxCandidatesPerEntity: 3.7 }),
    [true, true, 3],
  );
  assert.deepEqual(pick({ enrichmentEnabled: "yes", enrichmentMaxCandidatesPerEntity: -5 }), [false, false, 0]);
});

test("the enrichment provider turns snippets into candidates and keeps source URLs", async () => {
  const entity = { name: "Acme", type: "company", knownFacts: [], importanceLevel: "normal" } as const;
  const queries: string[] = [];
  const provider = new WebSearchProvider({
    searchFn: async (query) => {
      queries.push(query);
      // Junk from an untyped searchFn is ignored, not fatal.
      const junk = JSON.parse("[null, {}]");
      return [" local hit ", { snippet: "web hit", url: "https://a.example" }, "  ", ...junk];
    },
  });

  const candidates = await provider.enrich({ ...entity, knownFacts: [] });

  assert.equal(await provider.isAvailable(), true);
  assert.deepEqual(queries, ["Acme company"]);
  assert.deepEqual(
    candidates.map(({ text, sourceUrl }) => [text, sourceUrl]),
    [
      ["local hit", undefined],
      ["web hit", "https://a.example"],
    ],
  );
  const unconfigured = new WebSearchProvider();
  assert.equal(await unconfigured.isAvailable(), false);
  assert.deepEqual(await unconfigured.enrich({ ...entity, knownFacts: [] }), []);
});
