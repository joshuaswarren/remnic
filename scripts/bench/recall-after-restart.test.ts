import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LOADS, memoryIdsOf, type Restart, type RestartSample, summarize } from "./recall-after-restart.js";

const good = (ms: number): RestartSample => ({ ms, answered: true });
const restart = (first: RestartSample, following: RestartSample[] = [good(50)]): Restart => ({
  load: "none",
  listenMs: 1_000,
  first,
  following,
  writes: 0,
});

test("a fast answer without the asked memory is a failure, not a good time", () => {
  assert.equal(summarize([restart(good(50))], 200)[0]?.verdict, "ok");
  const empty = summarize([restart({ ms: 5, answered: false })], 200)[0];
  assert.equal(empty?.verdict, "BAD");
  assert.equal(empty?.first.wrong, 1);
  assert.equal(summarize([restart(good(50), [good(50), { ms: 5, answered: false }])], 200)[0]?.verdict, "BAD");
  assert.equal(summarize([restart({ ms: 900, answered: false })], 200)[0]?.verdict, "BAD", "wrong outranks slow");
});

test("the budget applies to the first recall and to the following ones, and is exclusive", () => {
  assert.equal(summarize([restart(good(200))], 200)[0]?.verdict, "OVER");
  assert.equal(summarize([restart(good(50), [good(200)])], 200)[0]?.verdict, "OVER");
  assert.equal(summarize([restart(good(199))], 200)[0]?.verdict, "ok");
});

test("a response that is not a recall holds no memories", () => {
  assert.deepEqual(memoryIdsOf({ memoryIds: ["a", 1, "b"] }), ["a", "b"]);
  for (const body of [null, "text", {}, { memoryIds: "a" }]) assert.deepEqual(memoryIdsOf(body), []);
});

test("real server restarts answer every recall under each load", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "recall-after-restart-test-"));
  try {
    const json = path.join(dir, "report.json");
    // The budget is out of reach on purpose: this checks the answers, not the speed of the host.
    const child = spawnSync(process.execPath, [
      "--conditions=remnic-source", "--import", "tsx", "scripts/bench/recall-after-restart.ts",
      "--scale", "smoke", "--budget-ms", "60000", "--json", json,
    ], {
      encoding: "utf8",
      timeout: 600_000,
      // By default the server answers without a memory after 650 ms, which a busy host can need.
      env: { ...process.env, REMNIC_RECALL_QMD_MS: "30000", REMNIC_RECALL_LOCAL_READ_MS: "30000" },
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const { report } = JSON.parse(await readFile(json, "utf8"));
    assert.deepEqual(report.map((row: { load: string }) => row.load), [...LOADS]);
    for (const row of report) {
      assert.equal(row.first.samples, 1);
      assert.equal(row.following.samples, 4);
      assert.equal(row.first.wrong + row.following.wrong, 0);
      if (row.load !== "none") assert.ok(row.writes > 0, `${row.load} wrote nothing`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
