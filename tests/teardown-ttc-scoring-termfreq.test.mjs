// Guards the teardown #13 pinned receipt, validator, and one-command runner.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { receiptProblems } from "../docs/teardowns/ttc-scoring-termfreq/validate-receipt.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEARDOWN = "docs/teardowns/ttc-scoring-termfreq";
const PINNED = readFileSync(path.join(ROOT, TEARDOWN, "receipt.json"), "utf8");
const posix = { skip: process.platform === "win32" ? "POSIX script" : false };
const withTsx = {
  skip: posix.skip || (existsSync(path.join(ROOT, "node_modules/tsx/package.json")) ? false : "tsx not installed"),
};

const canonical = (receipt) => `${JSON.stringify(receipt, null, 2)}\n`;

function sandbox(t, { pinned, freshBenchOutput } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "teardown-13-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, TEARDOWN);
  cpSync(path.join(ROOT, TEARDOWN), dir, { recursive: true });
  symlinkSync(path.join(ROOT, "node_modules"), path.join(root, "node_modules"));
  if (pinned) {
    const text = canonical(pinned);
    writeFileSync(path.join(dir, "receipt.json"), text);
    writeFileSync(path.join(dir, "SHA256SUMS"), `${createHash("sha256").update(text).digest("hex")}  receipt.json\n`);
  }
  if (freshBenchOutput !== undefined) {
    writeFileSync(path.join(dir, "bench.mts"), `process.stdout.write(${JSON.stringify(freshBenchOutput)});\n`);
  }
  return {
    dir,
    run: (...args) => spawnSync(path.join(dir, "run.sh"), args, { cwd: tmpdir(), encoding: "utf8" }),
  };
}

test("the pinned receipt passes validation and run.sh reproduces it byte for byte from any cwd", withTsx, () => {
  assert.deepEqual(receiptProblems(PINNED), []);
  const first = spawnSync(path.join(ROOT, TEARDOWN, "run.sh"), [], { cwd: tmpdir(), encoding: "utf8" });
  const second = spawnSync(path.join(ROOT, TEARDOWN, "run.sh"), [], { cwd: tmpdir(), encoding: "utf8" });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, PINNED);
  assert.equal(second.stdout, PINNED);
});

test("run.sh rejects unexpected arguments, drifted bench output, and SHA256SUMS drift", withTsx, (t) => {
  const badArg = sandbox(t).run("extra");
  assert.equal(badArg.status, 1);
  assert.equal(badArg.stdout, "");
  assert.match(badArg.stderr, /FAIL: usage: run\.sh/);

  const moved = JSON.parse(PINNED);
  moved.rows[0].ldaDirectionGetLookups += 1;
  const benchDrift = sandbox(t, { freshBenchOutput: canonical(moved) }).run();
  assert.equal(benchDrift.status, 1);
  assert.equal(benchDrift.stdout, "");
  assert.match(benchDrift.stderr, /FAIL: bench results differ from/);

  const hashDriftBox = sandbox(t, { freshBenchOutput: PINNED });
  writeFileSync(path.join(hashDriftBox.dir, "SHA256SUMS"), `${"0".repeat(64)}  receipt.json\n`);
  const hashDrift = hashDriftBox.run();
  assert.equal(hashDrift.status, 1);
  assert.equal(hashDrift.stdout, "");
  assert.match(hashDrift.stderr, /FAIL: receipt bytes differ from SHA256SUMS/);
});

test("validate-receipt rejects malformed JSON, wrong pins, broken counts, and bad verdicts", () => {
  const problemsWith = (change) => {
    const receipt = JSON.parse(PINNED);
    change(receipt);
    return receiptProblems(canonical(receipt)).join("\n");
  };

  assert.match(receiptProblems("null").join("\n"), /top level must have exactly the keys/);
  assert.match(problemsWith((r) => { r.pinnedCommit = [r.pinnedCommit]; }), /pinnedCommit must be/);
  assert.match(problemsWith((r) => { r.paperDois = []; }), /paperDois must be/);
  assert.match(problemsWith((r) => { r.status = "empty-scaffold"; }), /status must be measured/);
  assert.match(problemsWith((r) => { r.verdict = "not-reproduced"; }), /verdict must be reproduced/);
  assert.match(problemsWith((r) => { r.rows = []; }), /measured rows must number 6/);
  assert.match(problemsWith((r) => { r.rows.reverse(); }), /rows\[0\] must be entries 200, vocab 400/);
  assert.match(problemsWith((r) => { r.rows[0].sharedTermFreqCalls += 1; }), /sharedTermFreqCalls must be entries \+ 1/);
  assert.match(problemsWith((r) => { r.rows[2].ldaDirectionGetLookups += 1; }), /ldaDirectionGetLookups must be entries \* directionTerms/);
  assert.match(problemsWith((r) => { r.rows[1].identicalRanking = false; }), /verdict must be not-reproduced/);
});
