// Runs docs/teardowns/mmr-packed-tokens/run.sh against a pin with a changed count.
// The passing case is CI's run-twice job (scripts/check-teardown-scripts.mjs).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEARDOWN = "docs/teardowns/mmr-packed-tokens";
const PINNED = readFileSync(path.join(ROOT, TEARDOWN, "receipts.log"), "utf8");
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };

test("fails and shows the line when a count differs from the pin", options, (t) => {
  const drifted = PINNED.replace(/set-probes=\d+/, "set-probes=1");
  assert.notEqual(drifted, PINNED);
  const root = mkdtempSync(path.join(tmpdir(), "teardown-mmr-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(ROOT, TEARDOWN), path.join(root, TEARDOWN), { recursive: true });
  for (const dir of ["node_modules", "packages"]) {
    symlinkSync(path.join(ROOT, dir), path.join(root, dir));
  }
  writeFileSync(path.join(root, TEARDOWN, "receipts.log"), drifted);

  const { status, stderr } = spawnSync(path.join(root, TEARDOWN, "run.sh"), {
    cwd: tmpdir(),
    encoding: "utf8",
  });
  assert.equal(status, 1, stderr);
  assert.match(stderr, /^-\[receipt\] mmr .* set-probes=1 /m);
  assert.match(stderr, /FAIL: results differ from /);
});
