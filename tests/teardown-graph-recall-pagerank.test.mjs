// Runs teardowns/graph-recall-pagerank/run.sh in a synthetic checkout whose repro
// script replays a chosen log, and asserts what a contributor would see.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEARDOWN = "teardowns/graph-recall-pagerank";
const PINNED = readFileSync(path.join(ROOT, TEARDOWN, "receipts.log"), "utf8");
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };

function replay(t, log, exitCode = 0) {
  const root = mkdtempSync(path.join(tmpdir(), "teardown-pagerank-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(ROOT, TEARDOWN), path.join(root, TEARDOWN), { recursive: true });
  mkdirSync(path.join(root, "scripts"));
  writeFileSync(path.join(root, "replay.log"), log);
  writeFileSync(
    path.join(root, "scripts/repro-teardown-3-graph-pagerank.sh"),
    `#!/bin/sh\ncat replay.log\nexit ${exitCode}\n`,
    { mode: 0o755 }
  );
  return spawnSync(path.join(root, TEARDOWN, "run.sh"), { cwd: tmpdir(), encoding: "utf8" });
}

test("passes on another commit and Node version when the results match", options, (t) => {
  const log = PINNED.replace(/git HEAD: .*/, "git HEAD: 000000000").replace(/node: .*/, "node: v1.2.3");
  assert.notEqual(log, PINNED);
  const { status, stdout, stderr } = replay(t, log);
  assert.equal(status, 0, stderr);
  assert.ok(stdout.startsWith(log), stdout);
});

test("fails and shows the line when a count drifts", options, (t) => {
  const { status, stderr } = replay(t, PINNED.replace("fast=0", "fast=7"));
  assert.equal(status, 1);
  assert.match(stderr, /^\+\[receipt\] map-ops .*fast=7$/m);
  assert.match(stderr, /FAIL: results differ/);
});

for (const [receipt, drift, shown] of [
  ["accuracy", (log) => log.replace("identical=3084", "identical=3083"), /^\+\[receipt\] accuracy .*identical=3083$/m],
  ["result digest", (log) => log.replace(/ fast=[0-9a-f]{64}/, " fast=0000"), /^\+\[receipt\] results-sha256 .*fast=0000$/m],
  ["ablation flag", (log) => log.replace("kernels: both", "kernels: fast"), /^\+\[receipt\] kernels: fast$/m],
]) {
  test(`fails and shows the line when the ${receipt} drifts`, options, (t) => {
    const { status, stderr } = replay(t, drift(PINNED));
    assert.equal(status, 1);
    assert.match(stderr, shown);
  });
}

test("fails when the ablation was skipped", options, (t) => {
  const { status, stderr } = replay(t, "[receipt] teardown #3 repro start\n[receipt] SKIP ablation: no tsx\n");
  assert.equal(status, 1);
  assert.match(stderr, /FAIL: results differ/);
});

test("fails when the repro script fails, even if it printed every receipt", options, (t) => {
  assert.equal(replay(t, PINNED, 3).status, 3);
});
