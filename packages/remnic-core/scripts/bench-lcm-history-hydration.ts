import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LcmArchive } from "../src/lcm/archive.js";
import { LcmDag } from "../src/lcm/dag.js";
import { assembleCompressedHistoryWithTrace } from "../src/lcm/recall.js";
import { applyLcmSchema } from "../src/lcm/schema.js";
import { openBetterSqlite3 } from "../src/runtime/better-sqlite.js";

// Pass a baseline recall.ts from a checkout with dependencies, or save
// `git show <base>:packages/remnic-core/src/lcm/recall.ts` beside the current source.
const baselinePath = process.argv[2];
if (!baselinePath) throw new Error("Usage: tsx bench-lcm-history-hydration.ts <baseline-module>");
const baseline: typeof assembleCompressedHistoryWithTrace = (
  await import(pathToFileURL(path.resolve(baselinePath)).href)
).assembleCompressedHistoryWithTrace;
const db = openBetterSqlite3(":memory:");
try {
  applyLcmSchema(db);
  const archive = new LcmArchive(db);
  const dag = new LcmDag(db);
  for (const session of ["rolled-up", "leaf-only"]) {
    const leaves = session === "rolled-up" ? 4_096 : 8;
    db.transaction(() => {
      for (let turn = 0; turn < leaves * 4; turn += 1) {
        archive.appendMessage(session, turn, "user", `synthetic turn ${turn}`);
      }
      const insert = (index: number, width: number, depth: number) =>
        dag.insertNode({
          id: `${session}-${depth}-${index}`,
          session_id: session,
          depth,
          parent_id: null,
          summary_text: `Summary ${depth}/${index} 🧪`.padEnd(2_048, "x"),
          token_count: 500,
          msg_start: index * 4,
          msg_end: (index + width) * 4 - 1,
          escalation: 0,
          fallback_reason: null,
        });
      for (let i = 0; i < leaves; i += 1) insert(i, 1, 0);
      if (session === "rolled-up") {
        for (let i = 0; i < leaves; i += 16) insert(i, 16, 1);
        for (let i = 0; i < leaves; i += 256) insert(i, 256, 2);
      }
    })();
    const configs = Array.from({ length: session === "rolled-up" ? 20 : 100 }, (_, i) => ({
      freshTailTurns: 4 * (i % 5),
      budgetChars: 2_100 * (1 + (i % 4)),
    }));
    for (const config of configs) {
      const expected = baseline(dag, archive, session, config);
      assert.ok(expected.selectedSummaries.length > 0);
      assert.deepEqual(assembleCompressedHistoryWithTrace(dag, archive, session, config), expected);
    }
    const before: number[] = [];
    const after: number[] = [];
    const samples = { A: before, B: after };
    const arms: ("A" | "B")[] = ["A", "B", "B", "A"];
    for (let round = 0; round < 5; round += 1) {
      for (const arm of arms) {
        const assemble = arm === "A" ? baseline : assembleCompressedHistoryWithTrace;
        const beganAt = performance.now();
        for (const config of configs) assemble(dag, archive, session, config);
        samples[arm].push((performance.now() - beganAt) / configs.length);
      }
    }
    const median = (values: number[]) => {
      values.sort((a, b) => a - b);
      return (values[4] + values[5]) / 2;
    };
    console.log(`${session}: ${median(before).toFixed(3)} -> ${median(after).toFixed(3)} ms/query`);
  }
} finally {
  db.close();
}
