// node --conditions=remnic-source --import tsx scripts/bench/lcm-scoped-fts.ts <baseline-checkout>
// Baseline and current checkouts need dependencies installed from the same lockfile.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LcmArchive } from "../../packages/remnic-core/src/lcm/archive.js";
import { ensureLcmStateDir, openLcmDatabase } from "../../packages/remnic-core/src/lcm/schema.js";

const baseline = process.argv[2];
assert.ok(baseline, "pass a baseline checkout path");
// SAFETY: the supplied baseline checkout exports the same LcmArchive constructor and search APIs.
const { LcmArchive: BaselineArchive } = await import(pathToFileURL(path.resolve(
  baseline, "packages/remnic-core/src/lcm/archive.ts",
)).href) as { LcmArchive: typeof LcmArchive };

const messages = 60_000;
const queries = ["deploy", "rollback", "status report", "recovery"];

function workload(archive: LcmArchive, scope: "narrow" | "busy") {
  return queries.flatMap((query, i) => {
    const session = scope === "busy" ? "busy" : `chat-${i * 17}`;
    return [archive.search(query, 8, session), archive.searchWithContent(query, 8, session, 256)];
  });
}

const dir = await mkdtemp(path.join(tmpdir(), "remnic-lcm-scoped-fts-"));
try {
  await ensureLcmStateDir(dir);
  const db = openLcmDatabase(dir);
  try {
    const current = new LcmArchive(db);
    db.transaction(() => {
      for (let i = 0; i < messages; i++) {
        const action = ["deploy status report", "rollback notes", "service recovery"][(i * 7 + Math.floor(i / 11)) % 3];
        const body = `${action} for worker ${i % 37}. ` + "The team checked the service logs. ".repeat(i % 9);
        const session = i % 3 === 0 ? "busy" : `chat-${i % 239}`;
        current.appendMessage(session, i, i % 2 ? "assistant" : "user", body);
      }
    })();
    db.exec("INSERT INTO lcm_messages_fts(lcm_messages_fts) VALUES ('optimize'); ANALYZE");
    const variants = { A: new BaselineArchive(db), B: current };
    for (const scope of ["narrow", "busy"] as const) {
      const expected = workload(variants.A, scope);
      assert.ok(expected.every((hits) => hits.length === 8), `empty or underfilled baseline: ${scope}`);
      assert.deepEqual(workload(variants.B, scope), expected);
      const baseSamples: number[] = [];
      const headSamples: number[] = [];
      const samples = { A: baseSamples, B: headSamples };
      for (let round = 0; round < 3; round++) {
        const abba = [];
        for (const key of ["A", "B", "B", "A"] as const) {
          const start = performance.now();
          const hits = workload(variants[key], scope);
          const msPerQuery = (performance.now() - start) / hits.length;
          assert.deepEqual(hits, expected);
          samples[key].push(msPerQuery);
          abba.push(Number(msPerQuery.toFixed(2)));
        }
        console.log(JSON.stringify({ scope, round: round + 1, abbaMsPerQuery: abba }));
      }
      const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;
      console.log(JSON.stringify({
        scope, messages, queriesPerSample: expected.length,
        baseMsPerQuery: mean(baseSamples), headMsPerQuery: mean(headSamples),
        speedup: mean(baseSamples) / mean(headSamples),
      }));
    }
  } finally {
    db.close();
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
