// Guards docs/teardowns/surface-normalization/run.sh's pin of the empty
// receipt stub. The passing case is CI's run-twice job
// (scripts/check-teardown-scripts.mjs).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEARDOWN = "docs/teardowns/surface-normalization";
const PINNED = readFileSync(path.join(ROOT, TEARDOWN, "receipts.log"), "utf8");
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };

test("stdout repeats exactly and matches the empty stub", options, () => {
  const first = spawnSync(path.join(ROOT, TEARDOWN, "run.sh"), { cwd: ROOT, encoding: "utf8" });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, PINNED);
  const second = spawnSync(path.join(ROOT, TEARDOWN, "run.sh"), { cwd: ROOT, encoding: "utf8" });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, first.stdout);
});

test("fails and shows the line when the stub gains a count", options, (t) => {
  const drifted = `${PINNED}[receipt] surface-normalization spellings=7\n`;
  assert.notEqual(drifted, PINNED);
  const root = mkdtempSync(path.join(tmpdir(), "teardown-surface-normalization-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(ROOT, TEARDOWN), path.join(root, TEARDOWN), { recursive: true });
  writeFileSync(path.join(root, TEARDOWN, "receipts.log"), drifted);

  const { status, stderr } = spawnSync(path.join(root, TEARDOWN, "run.sh"), {
    cwd: tmpdir(),
    encoding: "utf8",
  });
  assert.equal(status, 1, stderr);
  assert.match(stderr, /^-\[receipt\] surface-normalization spellings=7$/m);
  assert.match(stderr, /FAIL: results differ from /);
});
