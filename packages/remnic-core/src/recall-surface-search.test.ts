import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Read once at module load: a generous local budget keeps a loaded runner from aborting the read.
process.env.REMNIC_RECALL_LOCAL_READ_MS = "60000";
const { EngramAccessService } = await import("./access-service.js");
const { parseConfig } = await import("./config.js");
const { rebuildMemoryProjection } = await import("./maintenance/rebuild-memory-projection.js");
const { Orchestrator } = await import("./orchestrator.js");

async function corpus(t: test.TestContext) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-surface-"));
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir, workspaceDir: path.join(memoryDir, "workspace"), qmdEnabled: true,
    qmdSearchStrategy: "lex", embeddingFallbackEnabled: false, namespacesEnabled: false,
    qmdRecallCacheTtlMs: 0,
  }));
  t.after(async () => {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  });
  orchestrator.qmd.probe = async () => false;
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  orchestrator.qmd.isAvailable = () => true;
  orchestrator.qmd.search = async () => [];
  const write = async (content: string) =>
    (await orchestrator.storage.writeMemory("fact", content, { source: "runbook" })).id;
  const british = await write("The dashboard colour is teal.");
  const american = await write("Café organization behavior notes.");
  const service = new EngramAccessService(orchestrator);
  const search = async (query: string) => {
    const result = await service.recall({ query, mode: "full", topK: 3, sessionKey: "surface", interactiveRecall: true });
    return { ids: result.memoryIds, sources: result.sourcesUsed };
  };
  return { memoryDir, orchestrator, british, american, search };
}

for (const projected of [true, false]) {
  const label = projected ? "FTS projection" : "lexical window";
  test(`${label}: prose matches across spellings and quoted phrases stay verbatim`, async (t) => {
    const { memoryDir, orchestrator, british, american, search } = await corpus(t);
    if (projected) await rebuildMemoryProjection({ memoryDir, storage: orchestrator.storage, dryRun: false });

    const color = await search("dashboard color");
    assert.deepEqual(color.ids, [british]);
    assert.ok(color.sources.includes(projected ? "local_fts5" : "local_lexical"));
    assert.deepEqual((await search("cafe organisation behaviour")).ids, [american]);
    assert.deepEqual((await search('"dashboard colour"')).ids, [british]);
    assert.deepEqual((await search('"organization behavior"')).ids, [american]);
    // Verbatim: a quoted spelling does not reach the other spelling.
    assert.deepEqual((await search('"color"')).ids, []);
    assert.deepEqual((await search('"organisation behaviour"')).ids, []);
  });
}
