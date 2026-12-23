/**
 * Before/after ranking quality and latency of `rerankProvider: "lexical"` on
 * LoCoMo's human-labelled evidence turns.
 *
 * For each question, SQLite FTS5 (BM25) picks 20 candidate turns from that
 * conversation. The same 20 are then reordered in process. Both orders are
 * scored against the labelled evidence, so the comparison is matched: same
 * questions, same candidates, only the order differs.
 *
 * The dataset is CC BY-NC 4.0 and is not part of this repository. Download
 * locomo10.json from https://github.com/snap-research/locomo and run:
 *   pnpm --filter @remnic/core exec tsx scripts/bench-lexical-rerank.ts <path to locomo10.json>
 *
 * The ranker's one weight was tuned on conversations 1-5. Conversations 6-10
 * are the held-out result. Prints one JSON object per split.
 */
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

import { parseRecallSearchQuery } from "../src/recall-tokenization.js";
import { rerankLexical } from "../src/rerank-lexical.js";

const POOL = 20;
const ADVERSARIAL_CATEGORY = 5; // questions without an answer in the conversation

interface LocomoTurn {
  speaker: string;
  dia_id: string;
  text: string;
  blip_caption?: string;
}
interface LocomoSample {
  conversation: Record<string, LocomoTurn[] | string>;
  qa: Array<{ question: string; category: number; evidence?: string[] }>;
}

interface Quality {
  precisionAt1: number;
  precisionAt5: number;
  recallAt5: number;
  mrr: number;
}

function score(ids: string[], gold: ReadonlySet<string>): Quality {
  const hits = ids.slice(0, 5).filter((id) => gold.has(id)).length;
  const first = ids.findIndex((id) => gold.has(id));
  return {
    precisionAt1: gold.has(ids[0] ?? "") ? 1 : 0,
    precisionAt5: hits / 5,
    recallAt5: hits / gold.size,
    mrr: first < 0 ? 0 : 1 / (first + 1),
  };
}

function mean(rows: Quality[]): Quality {
  const average = (key: keyof Quality) =>
    Number((rows.reduce((sum, row) => sum + row[key], 0) / rows.length).toFixed(4));
  return {
    precisionAt1: average("precisionAt1"),
    precisionAt5: average("precisionAt5"),
    recallAt5: average("recallAt5"),
    mrr: average("mrr"),
  };
}

const file = process.argv[2];
if (!file) throw new Error("usage: bench-lexical-rerank.ts <path to locomo10.json>");
// SAFETY: the published LoCoMo file; a different file fails on the first missing field below.
const samples = JSON.parse(await readFile(file, "utf8")) as LocomoSample[];

const db = new DatabaseSync(":memory:");
db.exec("CREATE VIRTUAL TABLE turns USING fts5(body, conversation UNINDEXED, turn UNINDEXED)");
const insert = db.prepare("INSERT INTO turns(body, conversation, turn) VALUES (?, ?, ?)");
const search = db.prepare(
  "SELECT turn, body FROM turns WHERE turns MATCH ? AND conversation = ? ORDER BY bm25(turns) LIMIT ?",
);

const splits = [
  { split: "tuning (conversations 1-5)", from: 0, to: 5 },
  { split: "held-out (conversations 6-10)", from: 5, to: 10 },
];
samples.forEach(({ conversation }, index) => {
  for (const [key, session] of Object.entries(conversation)) {
    if (!/^session_\d+$/.test(key) || !Array.isArray(session)) continue;
    for (const turn of session) {
      const image = turn.blip_caption ? ` [shares ${turn.blip_caption}]` : "";
      insert.run(`${turn.speaker}: ${turn.text}${image}`, String(index), turn.dia_id);
    }
  }
});

for (const { split, from, to } of splits) {
  const before: Quality[] = [];
  const after: Quality[] = [];
  const milliseconds: number[] = [];
  for (let index = from; index < Math.min(to, samples.length); index++) {
    for (const { question, category, evidence = [] } of samples[index]!.qa) {
      const gold = new Set(evidence.flatMap((id) => id.split(/[;,\s]+/)).filter(Boolean));
      const terms = parseRecallSearchQuery(question).termGroups.flat();
      if (category === ADVERSARIAL_CATEGORY || gold.size === 0 || terms.length === 0) continue;
      const match = terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
      const pool = search.all(match, String(index), POOL).map((row) => ({
        id: String(row.turn),
        snippet: String(row.body),
      }));
      const start = performance.now();
      const ranked = rerankLexical(question, pool);
      milliseconds.push(performance.now() - start);
      before.push(score(pool.map((c) => c.id), gold));
      after.push(score(ranked, gold));
    }
  }
  milliseconds.sort((a, b) => a - b);
  const percentile = (p: number) =>
    Number(milliseconds[Math.min(milliseconds.length - 1, Math.floor(p * milliseconds.length))]!.toFixed(3));
  console.log(JSON.stringify({
    split,
    questions: before.length,
    before: mean(before),
    after: mean(after),
    firstResult: {
      fixed: after.filter((row, i) => row.precisionAt1 > before[i]!.precisionAt1).length,
      broken: after.filter((row, i) => row.precisionAt1 < before[i]!.precisionAt1).length,
    },
    rerankMs: { p50: percentile(0.5), p95: percentile(0.95) },
  }, null, 2));
}
