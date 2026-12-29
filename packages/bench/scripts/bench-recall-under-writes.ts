/**
 * Recall latency on a store that is being written to.
 *
 * On a live server, extraction writes a memory every few seconds. Each write
 * moves the corpus version, so every recall after one is a first recall for
 * the caches keyed on that version. This measures that case through the full
 * recall pipeline (`orchestrator.recall`, the path the agent hooks use).
 *
 * Deterministic: seeds standing rules in dated folders into a mkdtemp scratch
 * store, then repeats N times: write one unrelated memory, time one recall with
 * a query not seen before. No network, no LLM, no embeddings; the QMD backend
 * is a stub with a fixed latency, as in bench-warm-index-recall.ts.
 *
 * Run via tsx from the repo root:
 *   pnpm --filter @remnic/bench exec tsx scripts/bench-recall-under-writes.ts
 * or with overrides (a live store had 1,064 rules in 69 folders):
 *   BENCH_RULE_FILES=1064 BENCH_RECALL_RUNS=30 \
 *     pnpm --filter @remnic/bench exec tsx scripts/bench-recall-under-writes.ts
 *
 * Prints one JSON object. The scratch store is removed on exit.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { Orchestrator, parseConfig } from "@remnic/core";

const RUNS = readPositiveInt("BENCH_RECALL_RUNS", 20);
const RULE_FILES = readPositiveInt("BENCH_RULE_FILES", 1_064);
const QMD_STUB_LATENCY_MS = readPositiveInt("BENCH_QMD_STUB_LATENCY_MS", 120);
const RULES_PER_FOLDER = 16;

function readPositiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, index)]);
}

const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-writes-bench-"));
const orchestrator = new Orchestrator(parseConfig({
  memoryDir,
  workspaceDir: path.join(memoryDir, "workspace"),
  qmdEnabled: true,
  qmdSearchStrategy: "lex",
  embeddingFallbackEnabled: false,
  namespacesEnabled: false,
}));
try {
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  orchestrator.qmd.isAvailable = () => true;

  // One rule goes through the store, so the copies have the file format the store writes.
  const rule = await orchestrator.storage.writeMemory(
    "rule",
    "Bench rule 0: name the commit in every report.",
    { source: "instant-correction-rule", tags: ["standing"] },
  );
  const fact = await orchestrator.storage.writeMemory("fact", "Citrine launch port is 8312.", { source: "conversation" });
  const seeded = await orchestrator.storage.readAllMemories();
  const ruleFile = seeded.find((m) => m.frontmatter.id === rule.id);
  const factFile = seeded.find((m) => m.frontmatter.id === fact.id);
  if (!ruleFile || !factFile) throw new Error("bench: seeded memory missing after write");
  const template = await readFile(ruleFile.path, "utf8");
  for (let i = 1; i < RULE_FILES; i++) {
    const day = new Date(Date.UTC(2026, 0, 1 + Math.floor(i / RULES_PER_FOLDER))).toISOString().slice(0, 10);
    const ruleId = `${rule.id}-${i}`;
    await mkdir(path.join(memoryDir, "rules", day), { recursive: true });
    await writeFile(
      path.join(memoryDir, "rules", day, `${ruleId}.md`),
      template.replaceAll(rule.id, ruleId).replace("Bench rule 0", `Bench rule ${i}`),
    );
  }
  orchestrator.qmd.search = async () => {
    await sleep(QMD_STUB_LATENCY_MS);
    return [{ path: factFile.path, docid: fact.id, score: 1, snippet: factFile.content }];
  };

  const timings: number[] = [];
  let recallsWithRule = 0;
  for (let i = 0; i <= RUNS; i++) {
    await orchestrator.storage.writeMemory("fact", `Bench note ${i}.`, { source: "conversation" });
    const start = performance.now();
    const context = await orchestrator.recall(`xylophone nebula ${i}`, "writes-bench");
    // Run 0 starts every cache and is not timed.
    if (i > 0) {
      timings.push(performance.now() - start);
      if (context.includes("Bench rule")) recallsWithRule += 1;
    }
  }
  const sorted = [...timings].sort((a, b) => a - b);
  process.stdout.write(`${JSON.stringify({
    benchmark: "recall-under-writes",
    runs: RUNS,
    ruleFiles: RULE_FILES,
    qmdStubLatencyMs: QMD_STUB_LATENCY_MS,
    recallsWithRule,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: percentile(sorted, 100),
  }, null, 2)}\n`);
} finally {
  try {
    await orchestrator.destroy();
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}
