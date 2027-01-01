// Runs docs/teardowns/hnsw-recall/run.sh in a synthetic checkout whose `node`
// replays chosen bench output, and asserts what a contributor would see.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEARDOWN = "docs/teardowns/hnsw-recall";
const PINNED = readFileSync(path.join(ROOT, TEARDOWN, "receipts.log"), "utf8");
/** What bench.mts printed in the pinned run, without run.sh's framing. */
const BENCH = PINNED.split("\n")
  .filter((line) => /^\[receipt\] (recall|vectors) /.test(line))
  .map((line) => line.slice("[receipt] ".length))
  .join("\n");
const PIN = "docs/teardowns/hnsw-recall/receipts.log";
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };

/** A checkout with the teardown, a stub tsx, and a `node` that replays `bench`. */
function replay(t, bench, { exitCode = 0, tsx = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "teardown-hnsw-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(ROOT, TEARDOWN), path.join(root, TEARDOWN), { recursive: true });
  mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
  if (tsx) writeFileSync(path.join(root, "node_modules/.bin/tsx"), "", { mode: 0o755 });
  mkdirSync(path.join(root, "bin"));
  writeFileSync(path.join(root, "bench.out"), bench);
  // run.sh asks the real node only for its version. Each bench call names one corpus
  // and replays that corpus's lines.
  writeFileSync(
    path.join(root, "bin/node"),
    [
      "#!/bin/sh",
      '[ "$1" = "--version" ] && exec "$REAL_NODE" "$@"',
      'grep " $(basename "$4" .i8)" "$BENCH_OUT"',
      'exit "$EXIT_CODE"\n',
    ].join("\n"),
    { mode: 0o755 },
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

test("prints the pinned log on any commit when the results match", options, (t) => {
  assert.ok(BENCH.length > 0, "the pinned log carries bench output");
  const { status, stdout, stderr } = replay(t, BENCH);
  assert.equal(status, 0, stderr);
  const withoutCommit = (log) => log.replace(/git HEAD: .*/, "git HEAD: <commit>");
  assert.equal(withoutCommit(stdout), withoutCommit(PINNED));
  assert.match(stdout, /git HEAD: (unknown|[0-9a-f]{7,})\n/);
});

test("fails and shows the line when a count drifts", options, (t) => {
  const bench = BENCH.replace(/(uniform n=4000 ef=160 found=)\d+/, "$1-1");
  assert.notEqual(bench, BENCH);
  const { status, stdout, stderr } = replay(t, bench);
  assert.equal(status, 1);
  assert.ok(!stdout.includes("results match"), stdout);
  assert.match(stderr, /^\+\[receipt\] recall uniform n=4000 ef=160 found=-1\/12000 /m);
  assert.match(stderr, new RegExp(`FAIL: results differ from ${PIN.replaceAll(".", "\\.")}`));
});

test("fails when the vector file is not the pinned one", options, (t) => {
  const bench = BENCH.replace(/(vectors glove-50d\.i8 .*sha256=)[0-9a-f]{64}/, `$1${"0".repeat(64)}`);
  assert.notEqual(bench, BENCH);
  const { status, stderr } = replay(t, bench);
  assert.equal(status, 1);
  assert.match(stderr, /^\+\[receipt\] vectors glove-50d\.i8 rows=20200 dim=50 sha256=0{64}$/m);
});

test("fails when the bench fails, even if it printed every receipt", options, (t) => {
  const { status, stdout, stderr } = replay(t, BENCH, { exitCode: 3 });
  assert.equal(status, 1, stderr);
  assert.equal(stdout, "");
  assert.match(stderr, /FAIL: bench\.mts failed/);
});

test("fails when tsx is not installed", options, (t) => {
  const { status, stderr } = replay(t, BENCH, { tsx: false });
  assert.equal(status, 1);
  assert.match(stderr, /FAIL: tsx is not installed; run pnpm install/);
});
