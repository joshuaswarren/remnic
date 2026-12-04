import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { EngramAccessHttpServer } from "./access-http.js";
import { EngramMcpServer } from "./access-mcp.js";
import { EngramAccessService } from "./access-service.js";
import { tokenCapabilityStore } from "./access-token-capabilities.js";
import { parseConfig } from "./config.js";
import type { NamespaceRecord } from "./namespaces/catalog.js";
import { Orchestrator } from "./orchestrator.js";

test("wide explicit search respects both principal and bearer grants", async (t) => {
  const memoryDir = await mkdtemp(join(tmpdir(), "wide-search-"));
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir,
    workspaceDir: memoryDir,
    namespacesEnabled: true,
    namespaceCatalogEnabled: true,
    defaultRecallNamespaces: ["self"],
    namespacePolicies: [
      { name: "orchard", readPrincipals: ["reader"], writePrincipals: ["writer"] },
      { name: "signal", readPrincipals: ["reader"], writePrincipals: ["writer"] },
      { name: "locked", readPrincipals: ["writer"], writePrincipals: ["writer"] },
    ],
  }));
  const record: NamespaceRecord = {
    namespace: "orchard",
    identityToken: "orchard",
    kind: "explicit",
    createdAt: "2026-01-01T00:00:00.000Z",
    storageDir: join(memoryDir, "orchard"),
    discoveredBy: "config",
  };
  t.mock.method(orchestrator.namespaceCatalog, "listNamespaces",
    async (...[, options]: Parameters<typeof orchestrator.namespaceCatalog.listNamespaces>) => {
      options?.onIncomplete?.("synthetic interrupted read");
      return [record];
    });
  const calls: string[][] = [];
  t.mock.method(orchestrator, "searchAcrossNamespaces",
    async ({ namespaces }: Parameters<typeof orchestrator.searchAcrossNamespaces>[0]) => {
      calls.push(namespaces ?? []);
      return [{ docid: "synthetic", path: "facts/canary.md", score: 1, snippet: "Synthetic canary" }];
    });
  t.mock.method(orchestrator, "filterPrivateSearchResults",
    async (results: Parameters<typeof orchestrator.filterPrivateSearchResults>[0]) => results);
  const service = new EngramAccessService(orchestrator);
  const server = new EngramAccessHttpServer({
    service,
    host: "127.0.0.1",
    port: 0,
    adminConsoleEnabled: false,
    principal: "reader",
    authTokenEntriesGetter: () => [{ token: "fictional-test-token", capabilities: { version: 1, namespaces: ["orchard", "locked"] } }],
  });

  try {
    const response = await tokenCapabilityStore.run({ version: 1, namespaces: ["orchard", "locked"] },
      () => service.memorySearch({ query: "canary", scope: "all", principal: "reader" }));
    assert.deepEqual(calls, [["orchard"]]);
    assert.equal(response.count, 1);
    assert.equal(response.scope, "all");
    assert.equal(response.inventoryComplete, false);

    const mcp = new EngramMcpServer(service);
    const mcpResponse = await tokenCapabilityStore.run({ version: 1, namespaces: ["orchard", "locked"] },
      () => mcp.handleRequest({
        jsonrpc: "2.0",
        method: "tools/call",
        id: 1,
        params: { name: "remnic.memory_search", arguments: { query: "canary", scope: "all" } },
      }, { principalOverride: "reader", namespaceOverride: "locked" }));
    assert.ok(mcpResponse && "result" in mcpResponse);
    assert.deepEqual(calls, [["orchard"], ["orchard"]]);

    const { port } = await server.start();
    const url = `http://127.0.0.1:${port}/remnic/v1/memories/search`;
    const headers = { authorization: "Bearer fictional-test-token", "content-type": "application/json" };
    const wide = await fetch(url, { method: "POST", headers, body: JSON.stringify({ query: "canary", scope: "all" }) });
    assert.equal(wide.status, 200);
    assert.deepEqual(await wide.json(), response);
    const ordinary = await fetch(url, { method: "POST", headers, body: JSON.stringify({ query: "canary" }) });
    assert.equal(ordinary.status, 403);
    await ordinary.arrayBuffer();
    assert.deepEqual(calls, [["orchard"], ["orchard"], ["orchard"]]);

    await assert.rejects(() => service.memorySearch({ query: "canary", scope: "all", namespace: "orchard", principal: "reader" }), /requires namespace support/);
    await assert.rejects(() => service.memorySearch({ query: "canary", scope: "all" }), /authenticated principal/);
    assert.equal(calls.length, 3);
  } finally {
    await server.stop();
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
