// Runs docs/teardowns/claim-dedup/run.sh in a synthetic checkout whose `node`
// replays chosen bench output, and asserts what a contributor would see.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEARDOWN = "docs/teardowns/claim-dedup";
/** What bench.mts printed in the pinned run, without run.sh's framing. */
const BENCH = readFileSync(path.join(ROOT, TEARDOWN, "receipts.log"), "utf8")
  .split("\n")
  .filter((line) => /^\[receipt\] (?:pair |threshold=)/.test(line))
  .map((line) => line.slice("[receipt] ".length))
  .join("\n");
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };

/** A checkout with the scaffold, a stub tsx, and a `node` that replays `bench`. */
function replay(t, bench, { exitCode = 0, tsx = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "teardown-claim-dedup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(ROOT, TEARDOWN), path.join(root, TEARDOWN), { recursive: true });
  mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
  if (tsx) writeFileSync(path.join(root, "node_modules/.bin/tsx"), "", { mode: 0o755 });
  mkdirSync(path.join(root, "bin"));
  writeFileSync(path.join(root, "bench.out"), bench);
  // run.sh asks the real node only for its version; the bench call replays the output.
  writeFileSync(
    path.join(root, "bin/node"),
    '#!/bin/sh\n[ "$1" = "--version" ] && exec "$REAL_NODE" "$@"\ncat "$BENCH_OUT"\nexit "$EXIT_CODE"\n',
    { mode: 0o755 }
  );
  return spawnSync(path.join(root, TEARDOWN, "run.sh"), {
    cwd: tmpdir(),
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${path.join(root, "bin")}${path.delimiter}${process.env.PATH}`,
      REAL_NODE: process.execPath,
      BENCH_OUT: path.join(root, "bench.out"),
      EXIT_CODE: String(exitCode),
    },
  });
}

test("passes on any commit when every result matches the pin", options, (t) => {
  const { status, stdout, stderr } = replay(t, BENCH);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /results match docs\/teardowns\/claim-dedup\/receipts\.log\n$/);
});

test("fails and shows the pair whose outcome drifted", options, (t) => {
  const drifted = BENCH.replace("pair port changed=merged", "pair port changed=kept");
  assert.notEqual(drifted, BENCH);
  const { status, stdout, stderr } = replay(t, drifted);
  assert.equal(status, 1);
  assert.doesNotMatch(stdout, /results match/);
  assert.match(stderr, /^\+\[receipt\] pair port changed=kept /m);
  assert.match(stderr, /FAIL: results differ from/);
});

test("fails when an ablation line is missing", options, (t) => {
  const { status, stderr } = replay(t, BENCH.split("\n").slice(0, -1).join("\n"));
  assert.equal(status, 1);
  assert.match(stderr, /^-\[receipt\] threshold=1\.00 /m);
});

test("fails when the bench fails, even if its output matches", options, (t) => {
  const { status, stdout, stderr } = replay(t, BENCH, { exitCode: 3 });
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /FAIL: bench\.mts failed/);
});

test("fails when tsx is not installed", options, (t) => {
  const { status, stdout, stderr } = replay(t, BENCH, { tsx: false });
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /FAIL: tsx is not installed; run pnpm install/);
});
