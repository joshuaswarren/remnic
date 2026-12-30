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
const PIN = `${TEARDOWN}/receipts.log`;
const PINNED = readFileSync(path.join(ROOT, TEARDOWN, "receipts.log"), "utf8");
/** What bench.mts printed in the pinned run, without run.sh's framing. */
const BENCH = PINNED.split("\n")
  .filter((line) => line.startsWith("[receipt] recall "))
  .map((line) => line.slice("[receipt] ".length))
  .join("\n");
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };

/** A checkout with the scaffold, a stub tsx, and a `node` that replays `bench`. */
function replay(t, bench, { exitCode = 0, tsx = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "teardown-hnsw-recall-"));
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

/** The log without the commit line, which names where a run was captured. */
function withoutCommit(log) {
  return log.replace(/git HEAD: .*/, "git HEAD: <commit>");
}

test("prints the pinned log on any commit when the results match", options, (t) => {
  assert.ok(BENCH.length > 0, "the pinned log carries bench output");
  const { status, stdout, stderr } = replay(t, BENCH);
  assert.equal(status, 0, stderr);
  assert.equal(withoutCommit(stdout), `${withoutCommit(PINNED)}[receipt] results match ${PIN}\n`);
  assert.match(stdout, /git HEAD: (unknown|[0-9a-f]{7,})\n/);
});

for (const [receipt, drift, shown] of [
  [
    "count",
    (log) => log.replace("ef=80 found=491/500", "ef=80 found=490/500"),
    /^\+\[receipt\] recall uniform n=4000 ef=80 found=490\/500 /m,
  ],
  [
    "last ablation line",
    (log) => log.replace(/^recall clustered n=4000 ef=160 .*\n?/m, ""),
    /^-\[receipt\] recall clustered n=4000 ef=160 /m,
  ],
]) {
  test(`fails and shows the line when a ${receipt} drifts`, options, (t) => {
    const bench = drift(BENCH);
    assert.notEqual(bench, BENCH);
    const { status, stdout, stderr } = replay(t, bench);
    assert.equal(status, 1);
    assert.ok(!stdout.includes("results match"), stdout);
    assert.match(stderr, shown);
    assert.match(stderr, new RegExp(`FAIL: results differ from ${PIN.replaceAll(".", "\\.")}`));
  });
}

test("fails when the bench fails, even if it printed every receipt", options, (t) => {
  const { status, stdout, stderr } = replay(t, BENCH, { exitCode: 3 });
  assert.equal(status, 1, stderr);
  assert.equal(stdout, "");
  assert.match(stderr, /FAIL: bench\.mts failed/);
});

test("fails when tsx is not installed", options, (t) => {
  const { status, stdout, stderr } = replay(t, BENCH, { tsx: false });
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /FAIL: tsx is not installed; run pnpm install/);
});
