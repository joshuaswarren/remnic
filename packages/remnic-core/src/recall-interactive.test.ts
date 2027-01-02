import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { json } from "node:stream/consumers";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { EngramAccessHttpServer } from "./access-http.js";
import { EngramAccessService, type EngramAccessRecallResponse } from "./access-service.js";
import { parseConfig } from "./config.js";
import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import { registerHostEmbeddingProvider } from "./host-embedding-provider.js";
import { __setProjectionReadonlyOpenerForTest, getMemoryProjectionPath, initializeMemoryProjectionDb } from "./memory-projection-store.js";
import { EmbedHelper } from "./search/embed-helper.js";
import { searchProjection } from "./orchestration/recall-interactive.js";
import { Orchestrator } from "./orchestrator.js";
import { ensureRecallFtsProjection } from "./recall-fts-projection.js";
import { parseRecallSearchQuery } from "./recall-tokenization.js";
import { openBetterSqlite3 } from "./runtime/better-sqlite.js";

async function fixture(t: test.TestContext, recallFastPathTtlMs?: number) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-interactive-"));
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir, workspaceDir: path.join(memoryDir, "workspace"), qmdEnabled: true,
    qmdSearchStrategy: "lex", embeddingFallbackEnabled: false, namespacesEnabled: false,
  }));
  const server = new EngramAccessHttpServer({
    service: new EngramAccessService(orchestrator), authToken: "test-token", port: 0, adminConsoleEnabled: false,
    recallFastPathTtlMs,
  });
  t.after(async () => {
    await server.stop();
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  });
  orchestrator.qmd.probe = async () => false;
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  const { id } = await orchestrator.storage.writeMemory("fact", "Citrine launch port is 8312.", {
    source: "conversation", tags: ["launch"],
  });
  await orchestrator.storage.writeMemory("fact", "Unrelated information about badgers.", { source: "import" });
  const { port } = await server.start();
  const url = `http://127.0.0.1:${port}/engram/v1/recall`;
  async function recall(query: string, tags?: string[], deadlineMs?: number, topK = 1, clientTimeoutMs = 1000) {
    const start = performance.now();
    const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
    const req = request(url, {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      signal: AbortSignal.timeout(clientTimeoutMs),
    }, resolve);
    req.on("error", reject);
    req.end(JSON.stringify({ query, mode: "full", sessionKey: "interactive", deadlineMs, topK, tags }));
    const response = await promise;
    assert.equal(response.statusCode, 200);
    // SAFETY: this is the typed HTTP recall route; assertions below verify its wire result.
    const result = await json(response) as EngramAccessRecallResponse;
    const elapsed = performance.now() - start;
    t.diagnostic(`${query}: ${elapsed.toFixed(1)} ms, ${result.count} results, ${result.sourcesUsed.join(",")}`);
    return { result, elapsed, cache: response.headers["x-engram-recall-fast-path"] };
  }
  orchestrator.qmd.isAvailable = () => true;
  return { memoryDir, id, orchestrator, recall };
}

test("partial HTTP searches reuse query embeddings without reusing the response", async (t) => {
  const { memoryDir, id, orchestrator, recall } = await fixture(t, 0);
  const memory = await orchestrator.storage.getMemoryById(id);
  assert.ok(memory);
  let calls = 0;
  t.after(registerHostEmbeddingProvider(memoryDir, {
    id: "test", embed: async () => [++calls, 1],
  }));
  const helper = new EmbedHelper({ ...orchestrator.config, embeddingFallbackEnabled: true, hostEmbeddingProviderEnabled: true });
  const seen: number[] = [];
  orchestrator.qmd.search = async (query) => {
    const vector = await helper.embed(query);
    assert.ok(vector);
    seen.push(vector[0]);
    vector[0] = 99;
    return [{ path: memory.path, docid: id, score: 1, snippet: memory.content }];
  };
  for (let i = 0; i < 2; i++) {
    const hit = await recall("xylophone nebula", undefined, undefined, 2, 5000);
    assert.equal(hit.cache, "miss");
    assert.deepEqual(hit.result.memoryIds, [id]);
  }
  assert.deepEqual(seen, [1, 1]);
  assert.equal(calls, 1);
  await helper.embed("xylophone nebula");
  assert.equal(calls, 2, "unscoped embedding must bypass recall cache");
});

test("FTS repeats skip MATCH but recheck visibility against the open projection", async (t) => {
  const { memoryDir, id, orchestrator, recall } = await fixture(t, 0);
  const other = await orchestrator.storage.writeMemory("fact", "Citrine staging.", { source: "import" });
  await rebuildMemoryProjection({ memoryDir, storage: orchestrator.storage, dryRun: false });
  let matches = 0;
  t.after(__setProjectionReadonlyOpenerForTest((file, options) => openBetterSqlite3(file, {
    ...options, verbose(sql) { if (String(sql).includes("recall_fts MATCH")) matches++; },
  })));
  orchestrator.qmd.search = async () => [];
  for (let i = 0; i < 2; i++) {
    const hit = await recall("Citrine", undefined, undefined, 2);
    assert.deepEqual(new Set(hit.result.memoryIds), new Set([id, other.id]));
    assert.ok(hit.result.sourcesUsed.includes("local_fts5"));
  }
  assert.equal(matches, 1);
  const db = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
  try {
    db.prepare("UPDATE memory_current SET private_record = 1 WHERE memory_id = ?").run(id);
    const visible = await recall("Citrine", undefined, undefined, 2);
    assert.deepEqual(visible.result.memoryIds, [other.id]);
    assert.doesNotMatch(visible.result.context, /8312/);
    assert.equal(matches, 1);
  } finally {
    db.close();
  }
  assert.ok(await orchestrator.storage.updateMemoryFrontmatter(other.id, { tags: ["support-passport-card"] }));
  const hidden = await recall("Citrine", undefined, undefined, 2);
  assert.deepEqual(hidden.result.memoryIds, []);
  assert.doesNotMatch(hidden.result.context, /staging|8312/);
});

test("a storage mutation outside HTTP evicts an identical HTTP recall", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.qmd.search = async () => [];
  assert.deepEqual((await recall("Citrine")).result.memoryIds, [id]);
  assert.equal((await recall("Citrine")).cache, "hit");
  assert.ok(await orchestrator.storage.updateMemory(id, "Citrine moved to port 9456."));
  const next = await recall("Citrine");
  assert.equal(next.cache, "miss");
  assert.doesNotMatch(next.result.context, /8312/);
  assert.match(next.result.context, /9456/);
  const memory = await orchestrator.storage.getMemoryById(id);
  assert.ok(memory);
  assert.ok(await orchestrator.storage.deleteMemoryForMaintenance(memory));
  const deleted = await recall("Citrine");
  assert.equal(deleted.cache, "miss");
  assert.deepEqual(deleted.result.memoryIds, []);
  assert.doesNotMatch(deleted.result.context, /9456/);
});

test("HTTP cold recall cancels a stalled QMD, serves scoped lexical results and respects tag filters", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  const signals: AbortSignal[] = [];
  orchestrator.qmd.search = async (_query, _collection, _limit, _options, execution) => {
    if (execution?.signal) signals.push(execution.signal);
    return new Promise<never>(() => {});
  };
  const { result, cache, elapsed } = await recall("Citrine launch port", undefined, 4000);
  assert.equal(cache, "miss");
  assert.ok(signals.length > 0 && signals.every(signal => signal.aborted));
  assert.deepEqual(result.memoryIds, [id]);
  assert.match(result.context, /8312/);
  assert.equal(result.results[0]?.source, "conversation");
  assert.equal(result.results[0]?.scope, orchestrator.config.defaultNamespace);
  assert.equal(result.fallbackUsed, true);
  assert.ok(result.sourcesUsed.includes("local_lexical"));
  // The bound proves the stall was cancelled, not the host's speed: a recall
  // that waited out the stalled QMD would blow the 1000 ms client timeout
  // long before the 4000 ms deadline. Healthy hosts land under 150 ms; a
  // loaded CI host has measured 213-320 ms with a correct result.
  assert.ok(elapsed < 1000, `cold recall took ${elapsed} ms`);
  const repeat = await recall("Citrine launch port");
  assert.equal(repeat.cache, "hit");
  assert.deepEqual(repeat.result.memoryIds, [id]);
  const filtered = await recall("Citrine launch port", ["unrelated"]);
  assert.equal(filtered.result.count, 0);
  assert.doesNotMatch(filtered.result.context, /8312/);
});

test("HTTP recall can serve a cached hybrid hit with no lexical overlap when QMD stalls", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.config.qmdSearchStrategy = "lex-vec";
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  const memory = await orchestrator.storage.getMemoryById(id);
  assert.ok(memory);
  orchestrator.qmd.search = async () => [{ path: memory.path, docid: id, score: 1, snippet: memory.content }];
  const query = "deployment socket";
  const primary = await recall(query);
  assert.deepEqual(primary.result.memoryIds, [id]);
  orchestrator.qmd.search = async () => new Promise<never>(() => {});
  const stale = await recall(query, ["launch"]);
  assert.equal(stale.cache, "miss");
  assert.deepEqual(stale.result.memoryIds, [id]);
  assert.ok(stale.result.sourcesUsed.includes("qmd_cache"));
  // Same contract as the cold-recall bound above: the stall is infinite, so a
  // stale-cache serve that triggered a fresh search would hit the client
  // timeout. Loaded hosts have measured ~560 ms on a correct serve.
  assert.ok(stale.elapsed < 1000, `cached hybrid fallback took ${stale.elapsed} ms`);
});

test("interactive recall does not admit stale hybrid rows after the retrieval ceiling", async (t) => {
  const { id, orchestrator } = await fixture(t);
  orchestrator.config.qmdSearchStrategy = "lex-vec";
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  const memory = await orchestrator.storage.getMemoryById(id);
  assert.ok(memory);
  const query = "deployment socket";
  const options = { interactiveRecall: true, mode: "full" as const, topK: 1, ensureMinimumRetrieval: true };
  orchestrator.qmd.search = async () => [{ path: memory.path, docid: id, score: 1, snippet: memory.content }];
  assert.match(await orchestrator.recall(query, "stale-ceiling", options), /8312/);

  const realNow = Date.now;
  let elapsedOffset = 1;
  t.mock.method(Date, "now", () => realNow() + elapsedOffset);
  orchestrator.qmd.search = async () => {
    // The cache lookup happens first, so it can see the stale entry. Model
    // QMD returning with the retrieval window already exhausted.
    elapsedOffset = 10_000;
    return [];
  };
  assert.doesNotMatch(await orchestrator.recall(query, "stale-ceiling", options), /8312/);
});

test("a stale hybrid entry cannot hide a current local match when QMD stalls", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  const old = await orchestrator.storage.getMemoryById(id);
  assert.ok(old);
  const { id: current } = await orchestrator.storage.writeMemory("fact", "Amber listener is 8421.", {
    source: "runbook", tags: ["listener"],
  });
  orchestrator.qmd.search = async () => [{ path: old.path, docid: id, score: 1, snippet: old.content }];
  const query = "Amber listener";
  assert.deepEqual((await recall(query)).result.memoryIds, [id]);
  orchestrator.qmd.search = async () => new Promise<never>(() => {});
  const updated = await recall(query, ["listener"]);
  assert.deepEqual(updated.result.memoryIds, [current]);
  assert.match(updated.result.context, /8421/);
});

test("partial QMD rows are kept when local search finds no token overlap", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  const memory = await orchestrator.storage.getMemoryById(id);
  assert.ok(memory);
  // One semantic hit under a limit of two, and the query tokens match nothing locally.
  orchestrator.qmd.search = async () => [{ path: memory.path, docid: id, score: 1, snippet: memory.content }];
  const { result } = await recall("xylophone nebula", undefined, undefined, 2);
  assert.deepEqual(result.memoryIds, [id]);
  assert.ok(result.sourcesUsed.includes("hot_qmd"));
});

test("HTTP FTS scoring reuses settled files, keeps admission fresh and sees edits", async (t) => {
  const { id, memoryDir, orchestrator, recall } = await fixture(t);
  const storage = await orchestrator.getStorage();
  orchestrator.qmd.search = async () => [];
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const memory = await storage.getMemoryById(id);
  assert.ok(memory);
  const prime = await recall("Citrine launch", undefined, undefined, 1, 10_000);
  assert.deepEqual(prime.result.memoryIds, [id]);
  const reads = t.mock.method(storage, "readMemoryByPath");
  const { result } = await recall("Citrine port", undefined, undefined, 1, 10_000);
  assert.ok(result.sourcesUsed.includes("local_fts5"));
  assert.deepEqual(result.memoryIds, [id]);
  assert.match(result.context, /8312/);
  // Admission, post-race recheck and serialization still read the winner.
  assert.equal(reads.mock.calls.filter(call => call.arguments[0] === memory.path).length, 3);

  const raw = await readFile(memory.path, "utf8");
  await writeFile(memory.path, raw.replace("Citrine", "Saffron").replace("8312", "8412"));
  // The old index still selects this file; only scoring the edit can reject the stale term.
  const stale = await recall("Citrine", undefined, undefined, 1, 10_000);
  assert.deepEqual(stale.result.memoryIds, []);
  const edited = await recall("launch port", undefined, undefined, 1, 10_000);
  assert.match(edited.result.context, /8412/);
  assert.doesNotMatch(edited.result.context, /8312/);
});

// A lock that keeps readers out exists only outside WAL mode. In WAL mode the index answers while a writer holds it.
for (const [mode, source] of [["wal", "local_fts5"], ["delete", "local_lexical"]] as const) {
test(`HTTP recall uses the FTS5 projection and does not wait for an exclusive lock (journal_mode ${mode})`, async (t) => {
  const { id, memoryDir, orchestrator, recall } = await fixture(t);
  await orchestrator.storage.writeMemory("preference", "Magnolia headset preference.", {
    source: "conversation", tags: ["support-passport-card"],
  });
  await rebuildMemoryProjection({ memoryDir, storage: orchestrator.storage, dryRun: false });
  orchestrator.qmd.search = async () => [];
  const indexed = await recall("Citrine");
  assert.deepEqual(indexed.result.memoryIds, [id]);
  assert.ok(indexed.result.sourcesUsed.includes("local_fts5"));
  const writer = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
  try {
    assert.equal(writer.pragma(`journal_mode = ${mode}`, { simple: true }), mode);
    writer.exec("BEGIN EXCLUSIVE");
    orchestrator.qmd.isAvailable = () => false;
    orchestrator.qmd.probe = async () => new Promise<never>(() => {});
    const locked = await recall("Citrine port");
    assert.deepEqual(locked.result.memoryIds, [id]);
    assert.ok(locked.result.sourcesUsed.includes(source));
    // The bound proves the busy projection lock did not block the recall: a
    // regression that waited on the lock would blow the 1000 ms client
    // timeout. Healthy hosts land under 150 ms; loaded hosts run slower.
    assert.ok(locked.elapsed < 1000, `busy recall took ${locked.elapsed} ms`);
    const privateMatch = await recall("Magnolia headset");
    assert.equal(privateMatch.result.count, 0);
    assert.doesNotMatch(privateMatch.result.context, /Magnolia/);
  } finally {
    writer.close();
  }
});
}

// The whole point is a search slower than the old 30 ms abort: a real clock is
// the system under test here, so a genuine 120 ms delay is deliberate (rule
// exception: integration test exercising the real deadline path).
test("a 120 ms QMD hybrid search succeeds under the live QMD budget", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  const memory = await orchestrator.storage.getMemoryById(id);
  assert.ok(memory);
  // Overlap-free query: local finds nothing, so the 120 ms QMD result is the
  // deliverable once it lands inside the raised budget.
  orchestrator.qmd.search = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    return [{ path: memory.path, docid: id, score: 1, snippet: memory.content }];
  };
  const { result } = await recall("xylophone nebula", undefined, undefined, 2);
  assert.deepEqual(result.memoryIds, [id]);
  assert.ok(result.sourcesUsed.includes("hot_qmd"));
  assert.ok(!result.fallbackUsed, "a 120 ms QMD search must not degrade to fallback");
});

test("FTS recall keeps phrase priority and validates each candidate under a symlinked memory root", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-interactive-paths-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "memories");
  const memoryDir = path.join(dir, "memory-link");
  const outside = path.join(dir, "outside");
  const dbPath = getMemoryProjectionPath(root);
  await mkdir(path.dirname(dbPath), { recursive: true });
  await mkdir(path.join(root, "facts"));
  await mkdir(outside);
  await symlink(root, memoryDir);
  for (const file of ["phrase.md", "prose.md", "private.md", "invalid.md"]) {
    await writeFile(path.join(root, "facts", file), file);
  }
  const secret = path.join(outside, "secret.md");
  await writeFile(secret, "outside");
  await symlink(secret, path.join(root, "facts", "escape.md"));
  await symlink(outside, path.join(root, "escape"));
  const linkedFolder = path.join(root, "linked");
  await symlink(path.join(root, "facts"), linkedFolder);

  const db = openBetterSqlite3(dbPath);
  try {
    initializeMemoryProjectionDb(db);
    ensureRecallFtsProjection(db);
    const insert = db.prepare(`
      INSERT INTO memory_current (
        memory_id, category, status, path_rel, path_valid, created_at, updated_at, source,
        confidence, confidence_tier, private_record, preview_text
      ) VALUES (?, 'fact', 'active', ?, ?, '2026-01-01', '2026-01-01', 'conversation', 1, 'high', ?, ?)
    `);
    const index = db.prepare("INSERT INTO recall_fts(rowid, preview_text, tags_json) VALUES (?, ?, '[]')");
    const rows = [
      ["facts/prose.md", "ballast", 1, 0],
      ["facts/phrase.md", "launch checklist", 1, 0],
      ["linked/prose.md", "ballast", 1, 0],
      ["facts/missing.md", "ballast", 1, 0],
      ["facts/phrase.md", "launch checklist", 1, 0],
      ["facts/escape.md", "launch checklist", 1, 0],
      ["escape/secret.md", "launch checklist", 1, 0],
      ["../outside/secret.md", "launch checklist", 1, 0],
      [secret, "launch checklist", 1, 0],
      ["facts/private.md", "launch checklist", 1, 1],
      ["facts/invalid.md", "launch checklist", 0, 0],
    ] as const;
    db.transaction(() => {
      for (const [row, [relative, text, valid, privateRecord]] of rows.entries()) {
        const { lastInsertRowid } = insert.run(String(row), relative, valid, privateRecord, text);
        index.run(lastInsertRowid, text);
      }
    })();
  } finally {
    db.close();
  }

  const query = parseRecallSearchQuery('"launch checklist" ballast');
  const [phrase, prose, alias, missing] = ["facts/phrase.md", "facts/prose.md", "linked/prose.md", "facts/missing.md"]
    .map(relative => path.join(memoryDir, relative));
  assert.deepEqual(searchProjection(memoryDir, query), [phrase, prose, alias, missing]);

  await writeFile(path.join(outside, "prose.md"), "outside");
  await unlink(linkedFolder);
  await symlink(outside, linkedFolder);
  assert.deepEqual(searchProjection(memoryDir, query), [phrase, prose, missing]);
});

test("a legacy projection without recall_fts still returns real memories", async (t) => {
  const { id, memoryDir, orchestrator, recall } = await fixture(t);
  await rebuildMemoryProjection({ memoryDir, storage: orchestrator.storage, dryRun: false });
  const projectionPath = getMemoryProjectionPath(memoryDir);
  const writer = openBetterSqlite3(projectionPath);
  try {
    // Simulate a pre-migration production DB: no recall_fts at all (the
    // external-content shadow tables go with it; no triggers exist on it).
    writer.exec("DROP TABLE recall_fts");
    writer.prepare("DELETE FROM meta WHERE key = 'recallFts'").run();
  } finally {
    writer.close();
  }
  orchestrator.qmd.isAvailable = () => false;
  orchestrator.qmd.probe = async () => new Promise<never>(() => {});
  const { result } = await recall("Citrine");
  // The legacy DB must still answer with the real memory through the lexical
  // window (never backend_unavailable); the projected-FTS label may or may not
  // appear because the projection source stays lexical here.
  assert.deepEqual(result.memoryIds, [id]);
  assert.match(result.context, /8312/);
  assert.ok(result.sourcesUsed.includes("local_lexical"));
  assert.ok(!result.sourcesUsed.includes("local_fts5"), "no recall_fts table: no FTS source label");
});

// Real clock on purpose: the bug is a QMD error that lands after the local
// read deadline has already passed.
/** Lift the HTTP ceiling (read per request) so a loaded runner cannot abort the whole recall. */
function liftRecallCeiling(t: test.TestContext) {
  const before = process.env.REMNIC_RECALL_QMD_MS;
  process.env.REMNIC_RECALL_QMD_MS = "60000";
  t.after(() => {
    if (before === undefined) delete process.env.REMNIC_RECALL_QMD_MS;
    else process.env.REMNIC_RECALL_QMD_MS = before;
  });
}

test("a late QMD backend error still serves local memories in the same request", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  liftRecallCeiling(t);
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  orchestrator.config.recallEnrichmentDeadlineMs = 400;
  const storage = await orchestrator.getStorage(orchestrator.config.defaultNamespace);
  const readWindow = storage.readMemoriesWindow.bind(storage);
  let reads = 0;
  t.mock.method(storage, "readMemoriesWindow", (options: Parameters<typeof readWindow>[0]) => {
    reads += 1;
    // Only the first, parallel local read hangs until its own budget aborts it.
    return reads === 1 ? new Promise<never>(() => {}) : readWindow(options);
  });
  orchestrator.qmd.search = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 320));
    throw new Error("qmd backend error");
  };
  // Two local reads plus a late QMD failure: allow for a loaded runner.
  const { result } = await recall("Citrine launch port", undefined, undefined, 1, 60_000);
  assert.equal(reads, 2);
  assert.deepEqual(result.memoryIds, [id]);
  assert.match(result.context, /8312/);
  assert.equal(result.fallbackUsed, true);
});

test("an empty QMD answer still serves local memories when the parallel local read ran out of time", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  liftRecallCeiling(t);
  const storage = await orchestrator.getStorage(orchestrator.config.defaultNamespace);
  const readWindow = storage.readMemoriesWindow.bind(storage);
  let reads = 0;
  t.mock.method(storage, "readMemoriesWindow", (options: Parameters<typeof readWindow>[0]) => {
    reads += 1;
    // Only the first, parallel local read hangs until its own budget aborts it.
    return reads === 1 ? new Promise<never>(() => {}) : readWindow(options);
  });
  // The lexical plan needs every query word in one memory, so a healthy QMD can answer with nothing.
  orchestrator.qmd.search = async () => [];
  const { result } = await recall("Citrine launch port", undefined, undefined, 1, 60_000);
  assert.deepEqual(result.memoryIds, [id]);
  assert.match(result.context, /8312/);
});

test("interactive recall does not start a second local read after its retrieval ceiling", async (t) => {
  const { orchestrator } = await fixture(t);
  orchestrator.qmd.search = async () => [];
  const storage = await orchestrator.getStorage(orchestrator.config.defaultNamespace);
  const readWindow = storage.readMemoriesWindow.bind(storage);
  const realNow = Date.now;
  let elapsedOffset = 0;
  let reads = 0;
  t.mock.method(Date, "now", () => realNow() + elapsedOffset);
  t.mock.method(storage, "readMemoriesWindow", (options: Parameters<typeof readWindow>[0]) => {
    if (++reads !== 1) return readWindow(options);
    options?.abortSignal?.addEventListener("abort", () => {
      // Model an overdue callback without sleeping past the full request ceiling.
      elapsedOffset = 10_000;
    }, { once: true });
    return new Promise<never>(() => {});
  });

  await orchestrator.recall("Citrine launch port", "expired-retry", {
    interactiveRecall: true, mode: "full", topK: 1, ensureMinimumRetrieval: true,
  });
  assert.equal(reads, 1, "a timed-out first read must not renew an exhausted budget");
});

test("a slow QMD search is dropped once local memory already has an answer", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  liftRecallCeiling(t);
  process.env.REMNIC_RECALL_QMD_HEDGE_MS = "20";
  t.after(() => delete process.env.REMNIC_RECALL_QMD_HEDGE_MS);
  let heldMs = Number.POSITIVE_INFINITY;
  orchestrator.qmd.search = async (_query, _collection, _limit, _options, execution) => {
    const started = performance.now();
    const aborted = Promise.withResolvers<never>();
    execution?.signal?.addEventListener("abort", () => {
      heldMs = performance.now() - started;
      aborted.reject(new Error("aborted"));
    });
    return aborted.promise;
  };
  // topK 2 with one lexical match: local alone cannot fill the limit.
  const { result } = await recall("Citrine launch port", undefined, undefined, 2, 60_000);
  assert.deepEqual(result.memoryIds, [id]);
  assert.ok(heldMs < 350, `QMD was held ${heldMs} ms, close to its full budget`);
});
