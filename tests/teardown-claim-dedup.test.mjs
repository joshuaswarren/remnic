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
const PINNED = readFileSync(path.join(ROOT, TEARDOWN, "receipts.log"), "utf8");
/** What the two benches printed in the pinned run, without run.sh's framing. */
const BENCH = PINNED.split("\n")
  .filter((line) => /^\[receipt\] (?:claims|paws|recall|alert) /.test(line))
  .map((line) => line.slice("[receipt] ".length))
  .join("\n");
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };

/** A checkout with the teardown, a stub tsx, and a `node` that replays `bench`. */
function replay(t, bench, { failing = "", tsx = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "teardown-claim-dedup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(ROOT, TEARDOWN), path.join(root, TEARDOWN), { recursive: true });
  mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
  if (tsx) writeFileSync(path.join(root, "node_modules/.bin/tsx"), "", { mode: 0o755 });
  mkdirSync(path.join(root, "bin"));
  writeFileSync(path.join(root, "bench.out"), bench);
  // run.sh asks the real node only for its version. Each bench call replays its own lines.
  writeFileSync(
    path.join(root, "bin/node"),
    [
      "#!/bin/sh",
      '[ "$1" = "--version" ] && exec "$REAL_NODE" "$@"',
      'case "$3" in',
      '  */bench.mts) grep -E "^(claims|paws) " "$BENCH_OUT" ;;',
      '  */recall.mts) grep -E "^(recall|alert) " "$BENCH_OUT" ;;',
      "esac",
      '[ "$(basename "$3")" != "$FAILING" ]\n',
    ].join("\n"),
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
      FAILING: failing,
    },
  });
}

test("prints the pinned log on any commit when the results match", options, (t) => {
  assert.ok(BENCH.length > 0, "the pinned log carries bench output");
  const { status, stdout, stderr } = replay(t, BENCH);
  assert.equal(status, 0, stderr);
  const withoutCommit = (log) => log.replace(/git HEAD: .*/, "git HEAD: <commit>");
  assert.equal(withoutCommit(stdout), withoutCommit(PINNED));
});

test("fails and shows the line when a pair count drifts", options, (t) => {
  const drifted = BENCH.replace(/(paws threshold=0\.72 different-merged=)\d+/, "$1-1");
  assert.notEqual(drifted, BENCH);
  const { status, stdout, stderr } = replay(t, drifted);
  assert.equal(status, 1);
  assert.doesNotMatch(stdout, /results match/);
  assert.match(stderr, /^\+\[receipt\] paws threshold=0\.72 different-merged=-1\/4464 /m);
  assert.match(stderr, /FAIL: results differ from docs\/teardowns\/claim-dedup\/receipts\.log/);
});

test("fails when recall starts showing both versions", options, (t) => {
  const drifted = BENCH.replace(/(recall default question-quotes=older) older-only=.*/, "$1 both=20");
  assert.notEqual(drifted, BENCH);
  const { status, stderr } = replay(t, drifted);
  assert.equal(status, 1);
  assert.match(stderr, /^\+\[receipt\] recall default question-quotes=older both=20$/m);
});

for (const failing of ["bench.mts", "recall.mts"]) {
  test(`fails when ${failing} fails, even if its output matches`, options, (t) => {
    const { status, stdout, stderr } = replay(t, BENCH, { failing });
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.ok(stderr.includes(`${failing} failed`), stderr);
    assert.match(stderr, /FAIL: a bench failed/);
  });
}

test("fails when tsx is not installed", options, (t) => {
  const { status, stdout, stderr } = replay(t, BENCH, { tsx: false });
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /FAIL: tsx is not installed; run pnpm install/);
});
