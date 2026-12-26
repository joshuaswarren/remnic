/**
 * Native-knowledge token-presence benchmark — `searchNativeKnowledge` in
 * `packages/remnic-core/src/native-knowledge.ts`.
 *
 * Two arms search the same chunk corpus with the same query:
 *
 *   - `legacy`: the single-normalization path verbatim — every field is
 *     normalized once and the joined normalized fields form the searchable
 *     text, but each chunk still splits that text into a token set and
 *     probes it with the query tokens.
 *
 *   - `live`: `searchNativeKnowledge` — the chunk text is padded with
 *     spaces once and each query token is probed with a single
 *     space-delimited `includes`, so no per-chunk token set is built.
 *
 * Rounds interleave legacy / live / live / legacy (ABBA) so corpus warmth
 * and clock drift land on both sides evenly. Parity is asserted on every
 * rep: the two arms must return byte-identical results, scores included.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-native-knowledge-search-token-presence.ts
 *        [--chunks=N] [--reps=N]
 */
import { performance } from "node:perf_hooks";
import process from "node:process";

import { searchNativeKnowledge, type NativeKnowledgeChunk } from "../src/native-knowledge.js";
import { legacySearchNativeKnowledge } from "../src/testing/legacy-native-knowledge-search-single-normalization.js";

interface Options {
  chunks: number;
  reps: number;
}

function parseArgs(): Options {
  const opts: Options = { chunks: 500, reps: 15 };
  for (const arg of process.argv.slice(2)) {
    const m = /^--(\w+)=(.+)$/.exec(arg);
    if (!m) continue;
    const key = m[1];
    if (key !== "chunks" && key !== "reps") continue;
    const value = Number(m[2]);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`--${key} must be a positive integer, got "${m[2]}"`);
    }
    opts[key] = value;
  }
  return opts;
}

/* ------------------------------------------------------------------ *
 * Deterministic corpus.
 * ------------------------------------------------------------------ */

const WORDS = [
  "roadmap",
  "deadline",
  "quarterly",
  "review",
  "handoff",
  "session",
  "workflow",
  "identity",
  "bootstrap",
  "summary",
  "memory",
  "release",
  "latency",
  "recall",
  "index",
  "cache",
  "migration",
  "schema",
  "budget",
  "priority",
  "incident",
  "postmortem",
  "customer",
  "invoice",
  "payment",
  "staging",
  "production",
  "observability",
  "dashboard",
  "pipeline",
  "ingest",
  "throughput",
  "rollback",
  "deploy",
  "feature",
  "flag",
  "experiment",
  "onboarding",
  "runbook",
  "escalation",
];

const SOURCE_KINDS: NativeKnowledgeChunk["sourceKind"][] = [
  "handoff",
  "daily_summary",
  "bootstrap_doc",
  "identity",
  "memory",
  "obsidian_note",
  "automation_note",
  "workspace_doc",
];

const AUTHORS = ["joshua", "remnic-agent", "openclaw", "codex"];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildCorpus(count: number): NativeKnowledgeChunk[] {
  const random = mulberry32(0x5eed18128);
  const chunks: NativeKnowledgeChunk[] = [];
  for (let index = 0; index < count; index += 1) {
    const sentenceCount = 8 + Math.floor(random() * 10);
    const sentences: string[] = [];
    for (let sentence = 0; sentence < sentenceCount; sentence += 1) {
      const wordCount = 6 + Math.floor(random() * 10);
      const words: string[] = [];
      for (let word = 0; word < wordCount; word += 1) {
        words.push(WORDS[Math.floor(random() * WORDS.length)] ?? "roadmap");
      }
      sentences.push(`${words.join(" ")} ${words[0] ?? "note"} ${index}`);
    }
    const content = sentences.join(". ");
    chunks.push({
      chunkId: `workspace:${index}:1-40`,
      sourcePath: `/workspace/notes/note-${index}.md`,
      title: `Note ${index} ${WORDS[index % WORDS.length] ?? "roadmap"}`,
      sourceKind: SOURCE_KINDS[index % SOURCE_KINDS.length] ?? "workspace_doc",
      startLine: 1,
      endLine: 40,
      content,
      notePath: `notes/note-${index}`,
      derivedDate: `2026-0${(index % 9) + 1}-1${index % 9}`,
      sessionKey: `session-${index % 37}`,
      workflowKey: `workflow-${index % 11}`,
      author: AUTHORS[index % AUTHORS.length],
      agent: AUTHORS[(index + 1) % AUTHORS.length],
      tags: [WORDS[index % WORDS.length] ?? "roadmap", `area-${index % 13}`],
      aliases: [`Alias ${index} ${WORDS[(index + 3) % WORDS.length] ?? "cache"}`],
      wikilinks: [`[[Note ${(index + 5) % count}]]`],
      backlinks: [`[[Note ${(index + 9) % count}]]`],
      namespace: "default",
      privacyClass: "normal",
      sourceHash: `hash-${index}`,
      mtimeMs: 1_700_000_000_000 + index,
    });
  }
  return chunks;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
  return sorted[middle] ?? 0;
}

const options = parseArgs();
const corpus = buildCorpus(options.chunks);
const query = "quarterly roadmap deadline handoff";
const maxResults = 12;

const live = (): void => {
  searchNativeKnowledge({ query, chunks: corpus, maxResults });
};
const legacy = (): void => {
  legacySearchNativeKnowledge({ query, chunks: corpus, maxResults });
};

// Warmup + parity gate.
for (let warmup = 0; warmup < 3; warmup += 1) {
  const liveResult = searchNativeKnowledge({ query, chunks: corpus, maxResults });
  const legacyResult = legacySearchNativeKnowledge({ query, chunks: corpus, maxResults });
  if (JSON.stringify(liveResult) !== JSON.stringify(legacyResult)) {
    console.error("PARITY FAILURE: live and legacy results differ before timing");
    process.exit(1);
  }
}

const legacyMs: number[] = [];
const liveMs: number[] = [];
for (let rep = 0; rep < options.reps; rep += 1) {
  let start = performance.now();
  legacy();
  legacyMs.push(performance.now() - start);

  start = performance.now();
  live();
  liveMs.push(performance.now() - start);

  start = performance.now();
  live();
  liveMs.push(performance.now() - start);

  start = performance.now();
  legacy();
  legacyMs.push(performance.now() - start);

  const liveResult = searchNativeKnowledge({ query, chunks: corpus, maxResults });
  const legacyResult = legacySearchNativeKnowledge({ query, chunks: corpus, maxResults });
  if (JSON.stringify(liveResult) !== JSON.stringify(legacyResult)) {
    console.error(`PARITY FAILURE: live and legacy results differ on rep ${rep}`);
    process.exit(1);
  }
}

const legacyMedian = median(legacyMs);
const liveMedian = median(liveMs);
console.log(`chunks=${options.chunks} reps=${options.reps} query="${query}"`);
console.log(`legacy median: ${legacyMedian.toFixed(3)} ms/query`);
console.log(`live   median: ${liveMedian.toFixed(3)} ms/query`);
console.log(`speedup: ${(legacyMedian / Math.max(liveMedian, Number.EPSILON)).toFixed(2)}x`);
console.log("parity: identical on every rep");
