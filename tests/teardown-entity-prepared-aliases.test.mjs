// Guards the teardown #12 scaffold: the pinned empty receipt, its validator and
// run.sh. The real bench runs in the entity-prepared-aliases-receipt CI job;
// the reproduce cases here use a stand-in so they can control its output.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { expectedRows, receiptProblems } from "../docs/teardowns/entity-prepared-aliases/validate-receipt.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEARDOWN = "docs/teardowns/entity-prepared-aliases";
const STUB = readFileSync(path.join(ROOT, TEARDOWN, "receipt.json"), "utf8");
const posix = { skip: process.platform === "win32" ? "POSIX script" : false };
const withTsx = {
  skip: posix.skip || (existsSync(path.join(ROOT, "node_modules/tsx/package.json")) ? false : "tsx not installed"),
};

const canonical = (receipt) => `${JSON.stringify(receipt, null, 2)}\n`;

function measured() {
  return {
    ...JSON.parse(STUB),
    status: "measured",
    commit: "a".repeat(40),
    hardware: { platform: "linux", arch: "x64", cpu: "test cpu" },
    verdict: "reproduced",
    rows: expectedRows().map(({ entities, turnText }) => ({
      entities,
      turnText,
      aliases: entities * 5,
      baselinePairs: entities * 40,
      indexedPairs: turnText === "ascii" ? entities : entities * 40,
      postingVisits: turnText === "ascii" ? entities : 0,
      identicalCandidates: true,
    })),
  };
}

/** A copy of the teardown with `pinned` as its receipt and a bench that prints `fresh`. */
function scaffold(t, { pinned, fresh } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "teardown-12-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, TEARDOWN);
  cpSync(path.join(ROOT, TEARDOWN), dir, { recursive: true });
  if (pinned) {
    const text = canonical(pinned);
    writeFileSync(path.join(dir, "receipt.json"), text);
    writeFileSync(path.join(dir, "SHA256SUMS"), `${createHash("sha256").update(text).digest("hex")}  receipt.json\n`);
  }
  if (fresh) {
    symlinkSync(path.join(ROOT, "node_modules"), path.join(root, "node_modules"));
    writeFileSync(path.join(dir, "bench.mts"), `process.stdout.write(${JSON.stringify(canonical(fresh))});\n`);
  }
  return { dir, run: (...args) => spawnSync(path.join(dir, "run.sh"), args, { cwd: tmpdir(), encoding: "utf8" }) };
}

test("the pinned stub is valid, empty, and printed without an install", posix, (t) => {
  const receipt = JSON.parse(STUB);
  assert.deepEqual(receiptProblems(STUB), []);
  assert.equal(receipt.status, "empty-scaffold");
  assert.deepEqual([receipt.commit, receipt.hardware, receipt.verdict, receipt.rows], [null, null, null, []]);

  const { status, stdout, stderr } = scaffold(t).run();
  assert.equal(status, 0, stderr);
  assert.equal(stdout, STUB);
});

test("reproduce fails with nothing on stdout while the receipt is the stub", posix, (t) => {
  const { status, stdout, stderr } = scaffold(t).run("reproduce");
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /FAIL: receipt\.json is an empty stub/);
});

test("run.sh rejects an unknown mode and a receipt that differs from SHA256SUMS", posix, (t) => {
  const { dir, run } = scaffold(t);
  assert.match(run("benchmark").stderr, /FAIL: unknown mode 'benchmark'/);

  writeFileSync(path.join(dir, "receipt.json"), canonical(measured()));
  const drifted = run();
  assert.equal(drifted.status, 1);
  assert.equal(drifted.stdout, "");
  assert.match(drifted.stderr, /FAIL: receipt\.json differs from SHA256SUMS/);
});

test("the validator ties results to the status and the verdict to the rows", () => {
  const problemsWith = (base, change) => {
    const receipt = structuredClone(base);
    change(receipt);
    return receiptProblems(canonical(receipt)).join("\n");
  };
  const stub = JSON.parse(STUB);
  assert.match(problemsWith(stub, (r) => { r.verdict = "reproduced"; }), /verdict must be null/);
  assert.match(problemsWith(stub, (r) => { r.status = "measured"; }), /measured rows must number 6/);
  assert.match(problemsWith(stub, (r) => { r.dependencies.tsx = "^4.0.0"; }), /dependencies must be/);

  assert.equal(problemsWith(measured(), () => {}), "");
  const broken = (change) => problemsWith(measured(), change);
  assert.match(broken((r) => { r.commit = [r.commit]; }), /commit must be a full 40-hex sha/);
  assert.match(broken((r) => { r.rows[1].identicalCandidates = false; }), /verdict must be not-reproduced/);
  assert.match(broken((r) => { r.rows[0].indexedPairs = r.rows[0].baselinePairs; }), /verdict must be not-reproduced/);
  assert.match(broken((r) => { r.rows[2].baselinePairs += 1; }), /rows\[2\]\.baselinePairs must be aliases \* turns/);
  assert.match(broken((r) => { r.rows.reverse(); }), /rows\[0\] must be entities 300, turnText ascii/);
});

test("reproduce compares verdict and rows, not commit or hardware", withTsx, (t) => {
  const pinned = measured();
  const elsewhere = { ...pinned, commit: "b".repeat(40), hardware: { ...pinned.hardware, cpu: "other cpu" } };
  const match = scaffold(t, { pinned, fresh: elsewhere }).run("reproduce");
  assert.equal(match.status, 0, match.stderr);
  assert.equal(match.stdout, canonical(elsewhere));

  const moved = structuredClone(pinned);
  moved.rows[0].indexedPairs += 1;
  const drift = scaffold(t, { pinned, fresh: moved }).run("reproduce");
  assert.equal(drift.status, 1);
  assert.equal(drift.stdout, "");
  assert.match(drift.stderr, /FAIL: verdict or rows differ from the pinned receipt/);
});
