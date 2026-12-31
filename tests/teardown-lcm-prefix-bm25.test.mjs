// Guards docs/teardowns/lcm-prefix-bm25/run.sh's validation of the pinned
// empty receipt stub: structure (schema v1), dependency pins, and bytes.
// The passing case is CI's run-twice job (scripts/check-teardown-scripts.mjs)
// and the receipt job in .github/workflows/teardown-scripts.yml.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("run.sh validates the scaffold from a bare root without node_modules", options, (t) => {
  const root = scaffoldRoot(t, "bare");
  const { status, stdout, stderr } = runScript(root);
  assert.equal(status, 0, stderr);
  assert.equal(stdout, RECEIPT);
  assert.match(stderr, /receipt structure and pins validated/);
  assert.match(stderr, /no benchmark ran/);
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

test("validator accepts the stub and fails when status claims measured rows", options, (t) => {
  const root = scaffoldRoot(t, "measured");
  const receiptPath = path.join(root, TEARDOWN, "receipt.json");
  const valid = spawnSync(process.execPath, [path.join(root, TEARDOWN, "validate-receipt.mjs"), receiptPath], {
    encoding: "utf8",
  });
  assert.equal(valid.status, 0, valid.stderr);

  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  receipt.status = "measured";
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

test("run.sh fails and shows the row when the structure breaks", options, (t) => {
  const root = scaffoldRoot(t, "structure");
  const receiptPath = path.join(root, TEARDOWN, "receipt.json");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  receipt.status = "measured";
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  const { status, stderr } = runScript(root);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /FAIL .*status measured requires at least one row/);
  assert.match(stderr, /FAIL: receipt structure is invalid/);
});

test("run.sh fails when the bytes drift without refreshing SHA256SUMS", options, (t) => {
  const root = scaffoldRoot(t, "bytes");
  const receiptPath = path.join(root, TEARDOWN, "receipt.json");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  receipt.fixedInputs.seed = 1;
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  const { status, stderr } = runScript(root);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /receipt bytes differ from SHA256SUMS/);
  assert.doesNotMatch(stderr, /receipt structure is invalid/);
});
