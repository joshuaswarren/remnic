// Runs scripts/repro-teardown-5-hnsw-recall.sh in a synthetic checkout whose
// `curl`, `sha256sum` and `node` replay chosen output, and checks that the
// published page quotes the pinned receipt.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const HERE = "docs/teardowns/hnsw-recall";
const SCRIPT = "scripts/repro-teardown-5-hnsw-recall.sh";
const PINNED = readFileSync(path.join(ROOT, HERE, "real-embeddings.receipts.log"), "utf8");
const PAGE = readFileSync(path.join(ROOT, HERE, "README.md"), "utf8");
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };

/** What ablate.mts printed for corpus 0 in the pinned run. */
const RERUN = PINNED.split("\n")
  .map((line) => line.replace(/^\[receipt\] /, ""))
  .filter((line) => / corpus=0 /.test(line))
  .join("\n");
const WIDTH = /^width corpus=0 n=20000 ef=160 found=(\d+)/m;

function shiftFound(delta) {
  const shifted = RERUN.replace(WIDTH, (line, found) => line.replace(`found=${found}`, `found=${Number(found) + delta}`));
  assert.notEqual(shifted, RERUN);
  return shifted;
}

function replay(t, rerun, { args = ["--corpus=0"], exitCode = 0, goodHash = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "teardown-hnsw-ablation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(ROOT, HERE), path.join(root, HERE), { recursive: true });
  cpSync(path.join(ROOT, SCRIPT), path.join(root, SCRIPT));
  mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
  mkdirSync(path.join(root, "bin"));
  const executable = (file, body) => writeFileSync(path.join(root, file), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  executable("node_modules/.bin/tsx", "");
  executable("bin/curl", 'while [ "$1" != "-o" ]; do shift; done\necho corpus > "$2"');
  const hash = readFileSync(path.join(ROOT, SCRIPT), "utf8").match(/SHA256=\(\s+([0-9a-f]{64})/)[1];
  executable("bin/sha256sum", `echo "${goodHash ? hash : "0".repeat(64)}  $1"`);
  // Two ablate.mts calls make up one rerun: the first prints it, the second nothing.
  writeFileSync(path.join(root, "rerun.out"), `${rerun}\n`);
  executable(
    "bin/node",
    `[ "$1" = "--import" ] || exec "$REAL_NODE" "$@"\ncat "${root}/rerun.out"\n: > "${root}/rerun.out"\nexit ${exitCode}`,
  );
  return spawnSync(path.join(root, SCRIPT), args, {
    cwd: tmpdir(),
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${path.join(root, "bin")}${path.delimiter}${process.env.PATH}`,
      REAL_NODE: process.execPath,
      REMNIC_TEARDOWN_CACHE: path.join(root, "cache"),
      REMNIC_TEARDOWN_CAPTURE: "",
    },
  });
}

/** Adds up one count over the three pinned corpora. */
function pooled(experiment, count) {
  const lines = PINNED.split("\n").filter((line) => experiment.test(line));
  assert.equal(lines.length, 3, `${experiment}`);
  return lines.reduce((sum, line) => sum + Number(line.match(new RegExp(` ${count}=(\\d+)`))[1]), 0).toLocaleString("en-US");
}

test("the page's fixed-budget table quotes the pinned counts", () => {
  for (const [label, graph] of [
    ["Production (`m=16`, `ef-construction=200`)", "m=16 ef-construction=200"],
    ["`m=8`", "m=8 "],
    ["`m=32`", "m=32 "],
    ["`ef-construction=100`", "ef-construction=100"],
    ["`ef-construction=400`", "ef-construction=400"],
  ]) {
    const line = new RegExp(`fixed-budget .*${graph}`);
    const row = PAGE.split("\n").find((text) => text.startsWith(`| ${label} |`));
    const [distances, found] = row?.split(" | ").slice(2, 4) ?? [];
    assert.deepEqual([distances, found], [pooled(line, "distances"), pooled(line, "found")], label);
  }
});

test("a rerun that matches the pin passes", options, (t) => {
  const { status, stdout, stderr } = replay(t, RERUN);
  assert.equal(status, 0, stderr);
  const [, counts, identical] = stdout.match(/corpus=0 (\d+) counts within 0\.5% of the pin, (\d+) identical/) ?? [];
  assert.ok(Number(counts) > 0, stdout);
  assert.equal(identical, counts);
});

test("drift inside the tolerance passes, and is counted as not identical", options, (t) => {
  const { status, stdout, stderr } = replay(t, shiftFound(-20));
  assert.equal(status, 0, stderr);
  const [, counts, identical] = stdout.match(/ (\d+) counts within .* (\d+) identical/);
  assert.equal(Number(identical), Number(counts) - 1);
});

test("drift outside the tolerance fails and names the count", options, (t) => {
  const { status, stdout, stderr } = replay(t, shiftFound(-21));
  assert.equal(status, 1);
  assert.match(stderr, /drift: width corpus=0 n=20000 ef=160: found is \d+, pinned \d+, allowed ±20/);
  assert.ok(!stdout.includes("repro complete"), stdout);
});

test("a rerun that drops an experiment fails", options, (t) => {
  const { status, stderr } = replay(t, RERUN.replace(/^fixed-budget .* m=8 .*\n/m, ""));
  assert.equal(status, 1);
  assert.match(stderr, /missing from the rerun: fixed-budget corpus=0 n=5000 m=8 /);
});

test("a failed ablation fails, even if it printed every count", options, (t) => {
  const { status, stderr } = replay(t, RERUN, { exitCode: 3 });
  assert.equal(status, 1);
  assert.match(stderr, /FAIL: ablate\.mts failed on corpus 0/);
});

test("a corpus with the wrong hash is rejected before it is used", options, (t) => {
  const { status, stdout, stderr } = replay(t, RERUN, { goodHash: false });
  assert.equal(status, 1);
  assert.match(stderr, /does not match its pinned SHA-256/);
  assert.ok(!stdout.includes("width "), stdout);
});

test("an unknown corpus is rejected", options, (t) => {
  const { status, stderr } = replay(t, RERUN, { args: ["--corpus=3"] });
  assert.equal(status, 1);
  assert.match(stderr, /usage: /);
});
