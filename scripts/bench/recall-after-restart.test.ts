import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AnswerSchema, LOADS, type Restart, type RestartSample, runQueueMsOf, summarize } from "./recall-after-restart.js";

const good = (ms: number, hostWaitMs: number | null = null): RestartSample => ({ ms, hostWaitMs, answered: true, indexed: true });
const restart = (first: RestartSample, following: RestartSample[] = [good(50)]): Restart => ({
  load: "none",
  listenMs: 1_000,
  first,
  following,
  writes: 0,
});

test("a fast answer without the asked memory is a failure, not a good time", () => {
  assert.equal(summarize([restart(good(50))], 200)[0]?.verdict, "ok");
  const empty = summarize([restart({ ...good(5), answered: false })], 200)[0];
  assert.equal(empty?.verdict, "BAD");
  assert.equal(empty?.first.wrong, 1);
  assert.equal(summarize([restart(good(50), [good(50), { ...good(5), answered: false }])], 200)[0]?.verdict, "BAD");
  assert.equal(summarize([restart({ ...good(900), answered: false })], 200)[0]?.verdict, "BAD", "wrong outranks slow");
});

test("a load that was not there is a failure, in any one of its restarts", () => {
  const under = (writes: number): Restart => ({ ...restart(good(50)), load: "writes", writes });
  assert.equal(summarize([under(3), under(5)], 200)[0]?.verdict, "ok");
  assert.equal(summarize([under(3), under(0)], 200)[0]?.verdict, "BAD");
  assert.equal(summarize([restart(good(50))], 200)[0]?.verdict, "ok", "no load at all needs no writes");
  const lookup = (indexed: boolean | null): RestartSample => ({ ...good(50), indexed });
  const without = (...samples: RestartSample[]): Restart => ({ ...restart(lookup(true), samples), load: "no_index" });
  assert.equal(summarize([without(lookup(false)), without(lookup(true), lookup(false))], 200)[0]?.verdict, "ok");
  assert.equal(summarize([without(lookup(false)), without(lookup(true))], 200)[0]?.verdict, "BAD", "an index all the time");
  assert.equal(summarize([without(lookup(null))], 200)[0]?.verdict, "BAD", "unknown is not a confirmed unindexed recall");
  assert.equal(summarize([without(lookup(null), lookup(false))], 200)[0]?.verdict, "ok", "a confirmed unindexed recall counts even when others are unknown");
});

test("the budget applies to the first recall and to the following ones, and is exclusive", () => {
  assert.equal(summarize([restart(good(200))], 200)[0]?.verdict, "OVER");
  assert.equal(summarize([restart(good(50), [good(200)])], 200)[0]?.verdict, "OVER");
  assert.equal(summarize([restart(good(199))], 200)[0]?.verdict, "ok");
});

test("waiting for a core on a busy host is not charged to the server, and everything else is", () => {
  const verdictOf = (first: RestartSample, following?: RestartSample[]) => summarize([restart(first, following)], 200)[0]?.verdict;
  assert.equal(verdictOf(good(900, 750), [good(900, 750)]), "ok");
  assert.equal(verdictOf(good(900, 700), [good(50, 0)]), "OVER", "200 ms of its own is over budget");
  assert.equal(verdictOf(good(50, 0), [good(900, 700)]), "OVER");
  assert.equal(verdictOf(good(250, 0), [good(50, 0)]), "OVER", "a slow answer on an idle host");
  const unmeasured = summarize([restart(good(900, 750)), restart(good(50))], 200)[0];
  assert.equal(unmeasured?.first.adjustedP95, null, "one sample without a measurement leaves only the wall clock");
  assert.equal(unmeasured?.verdict, "OVER");
});

test("the wait for a core is the second number the kernel reports", () => {
  assert.equal(runQueueMsOf("1500000 250000000 42\n"), 250);
  for (const line of ["", "1 2", "a b c", "1 2 3 4"]) assert.equal(runQueueMsOf(line), null);
});

test("a response that is not a recall holds no memories", () => {
  assert.deepEqual(AnswerSchema.parse({ memoryIds: ["a", "b"], count: 2 }).memoryIds, ["a", "b"]);
  for (const body of [null, "text", {}, { memoryIds: "a" }, { memoryIds: [1] }]) assert.deepEqual(AnswerSchema.parse(body).memoryIds, []);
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
    // Progress goes to stderr. What a wrong answer was goes to stdout.
    assert.equal(child.status, 0, `${child.stderr}\n${child.stdout}`);
    const { report } = JSON.parse(await readFile(json, "utf8"));
    assert.deepEqual(report.map((row: { load: string }) => row.load), [...LOADS]);
    for (const row of report) {
      assert.equal(row.first.samples, 1);
      assert.equal(row.following.samples, 4);
      assert.equal(row.first.wrong + row.following.wrong, 0);
      if (process.platform === "linux") assert.notEqual(row.first.adjustedP95, null, "the wait for a core was not measured");
      if (row.load === "writes" || row.load === "foreign_writer") assert.ok(row.writes > 0, `${row.load} wrote nothing`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
