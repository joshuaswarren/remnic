/**
 * After pnpm --filter @remnic/core build:
 *   npm install --prefix /tmp/remnic-vec sqlite-vec@0.1.9
 *   NODE_PATH=/tmp/remnic-vec/node_modules node --import tsx scripts/bench-daemon-hot-paths.ts [baseline-checkout]
 * Node 24.6+. Optional baseline uses that checkout's core sources, alternating
 * order each round. Synthetic data only, no running daemon or model.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { ObserveOutbox } from "../packages/plugin-pi/src/outbox.js";
import { SmartBuffer } from "../packages/remnic-core/src/buffer.js";
import { parseConfig } from "../packages/remnic-core/src/config.js";
import { searchProjection } from "../packages/remnic-core/src/orchestration/recall-interactive.js";
import { QmdClient } from "../packages/remnic-core/src/qmd.js";
import { parseRecallSearchQuery, scoreRecallSearchText } from "../packages/remnic-core/src/recall-tokenization.js";
import type { BufferState, BufferTurn } from "../packages/remnic-core/src/types.js";

const query = parseRecallSearchQuery("project colour deployment archive");
const docs = Array.from({ length: 48 }, (_, i) =>
  Array.from({ length: 36 }, (_, j) =>
    `Project ${i} log item ${j}: review the ${i % 2 ? "colour" : "color"} scheme with the team before deployment to region-${j}.`,
  ).join("\n"));

const head = { name: "head", scoreRecallSearchText, SmartBuffer, searchProjection, QmdClient };
type Engine = typeof head;
const engines = [head];
if (process.argv[2]) {
  const src = path.resolve(process.argv[2], "packages/remnic-core/src");
  const load = (file: string) => import(pathToFileURL(path.join(src, file)).href);
  engines.unshift({
    name: "base",
    scoreRecallSearchText: (await load("recall-tokenization.ts")).scoreRecallSearchText,
    SmartBuffer: (await load("buffer.ts")).SmartBuffer,
    searchProjection: (await load("orchestration/recall-interactive.ts")).searchProjection,
    QmdClient: (await load("qmd.ts")).QmdClient,
  });
}

async function measure(label: string, iterations: number, run: (engine: Engine) => void | Promise<void>) {
  const cases = engines.map(engine => ({ engine, samples: new Array<number>(), cpu: new Array<number>() }));
  for (let round = -2; round < 9; round++) {
    for (const { engine, samples, cpu } of cases) {
      const before = process.threadCpuUsage();
      const start = performance.now();
      for (let i = 0; i < iterations; i++) await run(engine);
      const elapsed = performance.now() - start;
      const { user, system } = process.threadCpuUsage(before);
      if (round >= 0) {
        samples.push(elapsed / iterations);
        cpu.push((user + system) / 1000 / iterations);
      }
    }
    cases.reverse();
  }
  for (const { engine, samples, cpu } of cases) {
    samples.sort((a, b) => a - b);
    cpu.sort((a, b) => a - b);
    console.log(JSON.stringify({ label, revision: engine.name, iterations, medianMs: samples[4], mainThreadCpuMs: cpu[4], samples }));
  }
}

async function searchBench(dir: string) {
  mkdirSync(path.join(dir, "state"));
  const db = new Database(path.join(dir, "state", "memory-projection.sqlite"));
  try {
    createRequire(import.meta.url)("sqlite-vec").load(db);
    db.exec(`CREATE TABLE memory_current(path_rel, path_valid, private_record, preview_text, tags_json);
      CREATE VIRTUAL TABLE recall_fts USING fts5(preview_text, tags_json, content='memory_current');
      CREATE VIRTUAL TABLE vectors USING vec0(embedding float[128]);`);
    const row = db.prepare("INSERT INTO memory_current VALUES (?, 1, 0, ?, '[]')");
    const vector = db.prepare("INSERT INTO vectors(rowid, embedding) VALUES (?, ?)");
    const embedding = (i: number) => Float32Array.from({ length: 128 }, (_, j) => Math.sin(i + j));
    db.transaction(() => {
      for (let i = 1; i <= 4096; i++) {
        row.run(`${i}.md`, i % 8 === 0 ? "project colour deployment archive" : "project");
        vector.run(BigInt(i), embedding(i));
      }
      db.exec("INSERT INTO recall_fts(recall_fts) VALUES ('rebuild')");
    })();
    for (let i = 8; i <= 48 * 8; i += 8) writeFileSync(path.join(dir, `${i}.md`), "project");
    const knn = db.prepare<[Float32Array], { rowid: number }>("SELECT rowid FROM vectors WHERE embedding MATCH ? AND k = 48 ORDER BY distance");
    const probe = embedding(33);
    const hit = (file: string, rank: number) => ({ path: file, docid: file, score: 1 / (1 + rank), snippet: "" });
    // Keep the production merge; replace remote legs with local FTS5 and vec0, excluding RPC and embedding.
    const clients = new Map(engines.map(engine => {
      const client = new engine.QmdClient("bench", 48);
      client.bm25Search = async () => (engine.searchProjection(dir, query) ?? []).map(hit);
      client.vectorSearch = async () => knn.all(probe).map((r, i) => hit(path.join(dir, `${r.rowid}.md`), i));
      return [engine, client] as const;
    }));
    await measure("fts5/4096", 20, engine => { assert.equal(engine.searchProjection(dir, query)?.length, 48); });
    await measure("hybrid/4096x128", 20, async engine => {
      assert.equal((await clients.get(engine)?.hybridSearch("project colour deployment archive"))?.length, 48);
    });
  } finally {
    db.close();
  }
}

const config = parseConfig({});
const empty = () => ({ turns: [], lastExtractionAt: null, extractionCount: 0 });
const entries = Object.fromEntries(Array.from({ length: 950 }, (_, i) => [`session-${i}`, empty()]));
const turns: BufferTurn[] = Array.from({ length: 64 }, (_, i) => ({
  role: "user", content: `progress report number ${i}`, timestamp: "2026-01-01T00:00:00Z", acceptedCapture: true,
}));
function buffer(engine: Engine) {
  return new engine.SmartBuffer(config, {
    async loadBuffer(): Promise<BufferState> { return { ...empty(), entries: structuredClone(entries) }; },
    async saveBufferSession() {}, async deleteBufferSession() {}, async saveBuffer() {},
  });
}

async function batchBench(engine: Engine) {
  const target = buffer(engine);
  await target.load();
  const batches = Array.from({ length: 8 }, (_, i) => ({ bufferKey: `session-${i}`, turns: turns.slice(i * 8, i * 8 + 8) }));
  const results = await target.addTurnsBounded(batches);
  assert.equal(results?.length, turns.length);
  assert.ok(results.some(({ outcome }) => outcome.decision === "extract_batch"));
  await target.flushPendingSave();
}

async function outboxBench(dir: string, engine: Engine) {
  const outbox = new ObserveOutbox(path.join(dir, "observe.jsonl"));
  const target = buffer(engine);
  for (let i = 0; i < 24; i++) {
    await outbox.enqueue({ sessionKey: `session-${i}`, cwd: dir, messages: [{ role: "user", content: turns[i].content }], messageHashes: [`hash-${i}`] });
  }
  const result = await outbox.drain(async (entry) => {
    const added = await target.addTurnsBoundedForObserveReplay([
      { bufferKey: entry.sessionKey, turns: [{ ...turns[0], content: String(entry.messages[0].content) }] },
    ], entry.id);
    assert.ok(Array.isArray(added) && added.length === 1);
  });
  await target.flushPendingSave();
  assert.equal(result.delivered, 24);
  assert.equal(result.pending, 0);
}

const dir = mkdtempSync(path.join(tmpdir(), "remnic-hot-paths-"));
try {
  await measure("score/48", 5, engine => {
    let sum = 0;
    for (const text of docs) sum += engine.scoreRecallSearchText(query, text);
    assert.equal(sum, 36);
  });
  await searchBench(dir);
  await measure("buffer/64", 15, batchBench);
  await measure("outbox/24", 1, engine => outboxBench(dir, engine));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
