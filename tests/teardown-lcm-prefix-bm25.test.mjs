// Guards docs/teardowns/lcm-prefix-bm25/run.sh's pinned measured receipt:
// structure (schema v2), dependency pins, exact fixed inputs, bytes, and a
// fresh counting-bench run. The passing case is CI's run-twice job
// (scripts/check-teardown-scripts.mjs) and the receipt job in
// .github/workflows/teardown-scripts.yml.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEARDOWN = "docs/teardowns/lcm-prefix-bm25";
const RECEIPT = readFileSync(path.join(ROOT, TEARDOWN, "receipt.json"), "utf8");
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };

/** A bare repo root with only the teardown and the lockfile it checks. */
function scaffoldRoot(t, name) {
  const root = mkdtempSync(path.join(tmpdir(), `teardown-${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(ROOT, TEARDOWN), path.join(root, TEARDOWN), { recursive: true });
  symlinkSync(path.join(ROOT, "pnpm-lock.yaml"), path.join(root, "pnpm-lock.yaml"));
  // The bench executes repository TypeScript through tsx and better-sqlite3.
  // A checkout has packages/ in place; linking node_modules keeps these copies small.
  symlinkSync(path.join(ROOT, "packages"), path.join(root, "packages"));
  symlinkSync(path.join(ROOT, "node_modules"), path.join(root, "node_modules"));
  return root;
}

function runScript(root, env = {}) {
  return spawnSync(path.join(root, TEARDOWN, "run.sh"), {
    cwd: tmpdir(),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("stdout repeats exactly and is the pinned receipt", options, () => {
  const first = spawnSync(path.join(ROOT, TEARDOWN, "run.sh"), { cwd: ROOT, encoding: "utf8" });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, RECEIPT);
  const second = spawnSync(path.join(ROOT, TEARDOWN, "run.sh"), { cwd: ROOT, encoding: "utf8" });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, first.stdout);
});

test("run.sh validates the scaffold from a copied root outside the checkout", options, (t) => {
  const root = scaffoldRoot(t, "copied");
  const { status, stdout, stderr } = runScript(root);
  assert.equal(status, 0, stderr);
  assert.equal(stdout, RECEIPT);
  assert.match(stderr, /running the scoped FTS counting bench/);
  assert.match(stderr, /bench results, receipt structure and pins validated/);
});

test("print-dependencies lists the three pins run.sh checks", options, () => {
  const { status, stdout } = spawnSync(
    process.execPath,
    [path.join(ROOT, TEARDOWN, "validate-receipt.mjs"), "--print-dependencies"],
    { encoding: "utf8" },
  );
  assert.equal(status, 0);
  assert.equal(stdout, "node=22.13.0\npnpm=10.32.1\nbetter-sqlite3=12.11.1\n");
});

test("validator accepts the measured receipt and fails when its rows are removed", options, (t) => {
  const root = scaffoldRoot(t, "measured");
  const receiptPath = path.join(root, TEARDOWN, "receipt.json");
  const valid = spawnSync(process.execPath, [path.join(root, TEARDOWN, "validate-receipt.mjs"), receiptPath], {
    encoding: "utf8",
  });
  assert.equal(valid.status, 0, valid.stderr);

  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  receipt.rows = [];
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  const invalid = spawnSync(process.execPath, [path.join(root, TEARDOWN, "validate-receipt.mjs"), receiptPath], {
    encoding: "utf8",
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /status measured requires at least one row/);
});

test("validator reports malformed nested objects instead of throwing", options, (t) => {
  const root = scaffoldRoot(t, "nested");
  const receiptPath = path.join(root, TEARDOWN, "receipt.json");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  receipt.dependencies = 1;
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  const scalarDeps = spawnSync(process.execPath, [path.join(root, TEARDOWN, "validate-receipt.mjs"), receiptPath], {
    encoding: "utf8",
  });
  assert.equal(scalarDeps.status, 1);
  assert.match(scalarDeps.stderr, /dependencies must be an object/);

  const measured = JSON.parse(readFileSync(path.join(ROOT, TEARDOWN, "receipt.json"), "utf8"));
  measured.status = "measured";
  measured.rows = [null];
  writeFileSync(receiptPath, `${JSON.stringify(measured, null, 2)}\n`);

  const nullRow = spawnSync(process.execPath, [path.join(root, TEARDOWN, "validate-receipt.mjs"), receiptPath], {
    encoding: "utf8",
  });
  assert.equal(nullRow.status, 1);
  assert.match(nullRow.stderr, /rows\[0\] must be an object/);
});

test("validator rejects a drifted fixed input", options, (t) => {
  const root = scaffoldRoot(t, "fixed-input");
  const receiptPath = path.join(root, TEARDOWN, "receipt.json");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  receipt.fixedInputs.seed = 1;
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  const { status, stderr } = spawnSync(
    process.execPath,
    [path.join(root, TEARDOWN, "validate-receipt.mjs"), receiptPath],
    { encoding: "utf8" },
  );
  assert.equal(status, 1);
  assert.match(stderr, /fixedInputs\.seed must be 20261230/);
});

test("validator runs when invoked through a symlinked directory", options, (t) => {
  const root = scaffoldRoot(t, "symlink-target");
  const linkParent = mkdtempSync(path.join(tmpdir(), "teardown-symlink-parent-"));
  t.after(() => rmSync(linkParent, { recursive: true, force: true }));
  const link = path.join(linkParent, "checkout");
  symlinkSync(root, link, "dir");

  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [path.join(link, TEARDOWN, "validate-receipt.mjs"), "--print-dependencies"],
    { encoding: "utf8" },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "node=22.13.0\npnpm=10.32.1\nbetter-sqlite3=12.11.1\n");
});

test("validator rejects a drifted dependency pin", options, (t) => {
  const root = scaffoldRoot(t, "deps");
  const receiptPath = path.join(root, TEARDOWN, "receipt.json");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  receipt.dependencies["better-sqlite3"] = "^12.6.2";
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  const { status, stderr } = spawnSync(
    process.execPath,
    [path.join(root, TEARDOWN, "validate-receipt.mjs"), receiptPath],
    { encoding: "utf8" },
  );
  assert.equal(status, 1);
  assert.match(stderr, /better-sqlite3 must be pinned to 12\.11\.1/);
});

test("run.sh rejects an installed better-sqlite3 version that differs from the pin", options, (t) => {
  const root = scaffoldRoot(t, "installed-sqlite");
  const modules = path.join(root, "node_modules");
  rmSync(modules, { force: true });
  mkdirSync(path.join(modules, "better-sqlite3"), { recursive: true });
  writeFileSync(path.join(modules, "better-sqlite3", "package.json"), `${JSON.stringify({ version: "0.0.0" })}\n`);

  const { status, stderr } = runScript(root);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /installed better-sqlite3 must be exactly 12\.11\.1, found 0\.0\.0/);
});

test("run.sh fails and shows the row when the structure breaks", options, (t) => {
  const root = scaffoldRoot(t, "structure");
  const receiptPath = path.join(root, TEARDOWN, "receipt.json");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  receipt.rows = [];
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  const { status, stderr } = runScript(root);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /FAIL .*status measured requires at least one row/);
  assert.match(stderr, /FAIL: receipt structure is invalid/);
});

test("run.sh fails when SHA256SUMS drifts from the pinned receipt bytes", options, (t) => {
  const root = scaffoldRoot(t, "bytes");
  writeFileSync(path.join(root, TEARDOWN, "SHA256SUMS"), `${"0".repeat(64)}  receipt.json\n`);

  const { status, stderr } = runScript(root);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /receipt bytes differ from SHA256SUMS/);
  assert.doesNotMatch(stderr, /receipt structure is invalid/);
});
