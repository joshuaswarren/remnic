import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EngramAccessHttpServer, EngramAccessService, Orchestrator, parseConfig } from "@remnic/core";
import type { EngramAccessRecallResponse } from "@remnic/core";
import { rebuildMemoryProjection } from "@remnic/core/maintenance/rebuild-memory-projection.js";
import { normalizeRecallTokens } from "@remnic/core/recall-tokenization.js";
import { openBetterSqlite3 } from "@remnic/core/runtime/better-sqlite.js";
import { buildCorpus, CONTEXT_CHARS, type Evidence, questions, SCOPE, TOP_K } from "./fixture.js";
import { evaluateLift, type Pair } from "./gate.js";

export function recallEvidence(response: EngramAccessRecallResponse, corpus: Map<string, Evidence>): string[] {
  if (!response.count || response.count !== response.results.length || response.count > TOP_K) {
    throw new Error("Incomplete recall response");
  }
  if (!response.sourcesUsed.includes("local_fts5")) throw new Error("Recall did not use the local index");
  return response.results.map(row => {
    const page = corpus.get(row.id);
    if (!page || !row.source?.trim() || row.source !== page.source || row.scope !== page.scope
      || row.path !== page.path || row.content?.trim() !== page.body) {
      throw new Error(`Unverified source, scope or content for ${row.id}`);
    }
    return row.content.trim();
  });
}

async function pairedAnswers(): Promise<Pair[]> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-lift-"));
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir, workspaceDir: path.join(memoryDir, "workspace"), qmdEnabled: false,
    temporalBiTemporal: true, embeddingFallbackEnabled: false, namespacesEnabled: false,
  }));
  const server = new EngramAccessHttpServer({
    service: new EngramAccessService(orchestrator), port: 0, authToken: "memory-lift", adminConsoleEnabled: false,
  });
  const plain = openBetterSqlite3(":memory:");
  try {
    await orchestrator.initialize();
    await orchestrator.deferredReady;
    const corpus = await buildCorpus(orchestrator.storage);
    await rebuildMemoryProjection({ memoryDir, storage: orchestrator.storage, dryRun: false });
    plain.exec("CREATE VIRTUAL TABLE pages USING fts5(body, retired UNINDEXED)");
    const add = plain.prepare("INSERT INTO pages (body, retired) VALUES (?, ?)");
    for (const page of corpus.values()) add.run(page.body, Number(page.retired));
    const search = plain.prepare<[string, number, number], { body: string }>(
      "SELECT body FROM pages WHERE pages MATCH ? AND retired <= ? ORDER BY rank, body LIMIT ?",
    );
    const { port } = await server.start();
    const pairs: Pair[] = [];
    for (const { subject } of questions) {
      const query = `What is the ${subject}?`;
      const terms = normalizeRecallTokens(query).map(word => `"${word}"`).join(" OR ");
      const baseline = search.all(terms, 1, TOP_K).map(row => row.body);
      const activeOnly = search.all(terms, 0, TOP_K).map(row => row.body);
      const response = await fetch(`http://127.0.0.1:${port}/engram/v1/recall`, {
        method: "POST", headers: { authorization: "Bearer memory-lift", "content-type": "application/json" },
        body: JSON.stringify({ query, mode: "full", namespace: SCOPE, topK: TOP_K, disclosure: "section" }),
        signal: AbortSignal.timeout(1000),
      });
      if (!response.ok) throw new Error(`Recall failed: HTTP ${response.status}`);
      // SAFETY: recallEvidence verifies each HTTP row against its persisted page before use.
      const recalled = recallEvidence(await response.json() as EngramAccessRecallResponse, corpus);
      const answer = (rows: string[]) => {
        const context = rows.join("\n").slice(0, CONTEXT_CHARS);
        const prefix = `The ${subject} is `;
        const line = context.split("\n").find(item => item.startsWith(prefix));
        return line?.slice(prefix.length).replace(/\.$/, "") ?? "";
      };
      if (!baseline.length || !activeOnly.length) throw new Error(`Empty search for ${subject}`);
      pairs.push({ subject, plain: answer(baseline), activeOnly: answer(activeOnly), recall: answer(recalled) });
    }
    return pairs;
  } finally {
    plain.close();
    await server.stop();
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

export async function runMemoryLift(negativeControl = false) {
  const pairs = await pairedAnswers();
  const measured = evaluateLift(pairs);
  if (!negativeControl) return measured;
  const identical = evaluateLift(pairs.map(row => ({ ...row, recall: row.plain })));
  const gate_caught = !identical.pass && identical.lift === 0;
  return { ...measured, pass: measured.pass && gate_caught, gate_caught, identical };
}
