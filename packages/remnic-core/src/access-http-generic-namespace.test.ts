import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { EngramAccessHttpServer } from "./access-http.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator } from "./orchestrator.js";
import { EngramAccessService } from "./access-service.js";
import { parseConfig } from "./config.js";

async function setup(t: TestContext, namespacesEnabled = true) {
  const calls: Array<{ tool: string; namespace: unknown; principal: unknown }> = [];
  const record = (tool: string) => async (args: { namespace?: string; authenticatedPrincipal?: string; principal?: string }) => {
    calls.push({ tool, namespace: args.namespace, principal: args.authenticatedPrincipal ?? args.principal });
    return { results: [], count: 0, context: "", namespace: args.namespace };
  };
  const memoryDir = await mkdtemp(join(tmpdir(), "remnic-http-namespace-"));
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  const service = new EngramAccessService(new Orchestrator(parseConfig({
    memoryDir,
    workspaceDir: join(memoryDir, "workspace"),
    namespacesEnabled,
    defaultNamespace: "main",
    qmdEnabled: false,
    embeddingFallbackEnabled: false,
  })));
  t.mock.method(service, "memorySearch", record("search"));
  t.mock.method(service, "recall", record("recall"));
  t.mock.method(service, "memoryStore", record("store"));
  t.mock.method(service, "observe", record("observe"));
  const server = new EngramAccessHttpServer({
    service,
    port: 0,
    adminConsoleEnabled: false,
    principal: "operator",
    authTokenEntriesGetter: () => [
      { token: "limited", capabilities: { version: 1, namespaces: ["alpha"] } },
      { token: "operator", capabilities: { version: 1 } },
    ],
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  async function call(
    header?: string,
    args: { query?: string; namespace?: string; content?: string; sessionKey?: string; messages?: { role: string; content: string }[] } = { query: "term" },
    token = "operator",
    name = "remnic_memory_search",
  ) {
    const headers = new Headers({
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-engram-principal": "untrusted",
    });
    if (header !== undefined) headers.set("x-engram-namespace", header);
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1, params: { name, arguments: args } }),
    });
    const text = await response.text();
    if (response.ok) {
      const body = JSON.parse(text);
      assert.ok(body.result && !body.result.isError, text);
    }
    return response.status;
  }
  return { calls, call };
}

test("generic HTTP MCP defaults are request-local across reads and writes and never set the principal", async (t) => {
  const { call, calls } = await setup(t);
  await Promise.all([
    call("alpha"),
    call("beta", { query: "term" }, "operator", "remnic_recall"),
    call("gamma", { content: "sample memory" }, "operator", "remnic_memory_store"),
    call("delta", {
      sessionKey: "test-session",
      messages: [{ role: "user", content: "sample observation" }],
    }, "operator", "remnic_observe"),
  ]);
  assert.deepEqual(calls.map(c => [c.tool, c.namespace, c.principal]).sort(), [
    ["observe", "delta", "operator"],
    ["recall", "beta", "operator"],
    ["search", "alpha", "operator"],
    ["store", "gamma", "operator"],
  ]);
  const headerless = await call();
  assert.equal(headerless.status, 200);
  assert.equal(calls[4]?.namespace, undefined);
});

test("authorization and dispatch agree on explicit and default MCP namespaces", async (t) => {
  const { call, calls } = await setup(t);
  const query = { query: "term" };
  assert.equal(await call("alpha", query, "limited"), 200);
  assert.equal(await call("beta", { ...query, namespace: "alpha" }, "limited"), 200);
  assert.equal(await call("beta", query, "limited"), 403);
  assert.equal(await call("alpha", { ...query, namespace: "beta" }, "limited"), 403);
  assert.equal(await call("bad/path"), 400);
  assert.equal(await call("alpha", { ...query, namespace: "" }, "limited"), 400);
  assert.deepEqual(calls.map(c => c.namespace), ["alpha", "alpha"]);
});

test("flat servers ignore the generic namespace header", async (t) => {
  const { call, calls } = await setup(t, false);
  assert.equal(await call("other"), 200);
  assert.deepEqual(calls.map(c => c.namespace), [undefined]);
});
