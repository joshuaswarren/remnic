// Guards docs/teardowns/graph-dense-links/run.sh: validation of the pinned
// empty receipt stub (structure against schema v1, dependency pins, bytes),
// and the `reproduce` gate, which must fail cleanly until a measured receipt
// is pinned. The passing default-mode case is CI's run-twice job
// (scripts/check-teardown-scripts.mjs) and the receipt job in
// .github/workflows/teardown-scripts.yml.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  REQUIRED_DEPENDENCIES,
  REQUIRED_FIXED_INPUTS,
  RECEIPT_SCHEMA_VERSION,
  TEARDOWN_SLUG,
} from "../docs/teardowns/graph-dense-links/validate-receipt.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEARDOWN = "docs/teardowns/graph-dense-links";
const HERE = path.join(ROOT, TEARDOWN);
const RECEIPT = readFileSync(path.join(HERE, "receipt.json"), "utf8");
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };
const tsxOptions = {
  skip: process.platform === "win32"
    ? "POSIX scripts"
    : !existsSync(path.join(ROOT, "node_modules/tsx/package.json"))
      ? "tsx not installed"
      : false,
};

const canonical = (receipt) => `${JSON.stringify(receipt, null, 2)}\n`;

/** Writes the receipt beside a refreshed SHA256SUMS, so only the intended drift fails. */
function pinReceipt(root, receipt) {
  const text = canonical(receipt);
  writeFileSync(path.join(root, TEARDOWN, "receipt.json"), text);
  const digest = createHash("sha256").update(text).digest("hex");
  writeFileSync(path.join(root, TEARDOWN, "SHA256SUMS"), `${digest}  receipt.json\n`);
}

/** A bare repo root with only the teardown and the lockfile it checks; optionally node_modules for tsx. */
function scaffoldRoot(t, name, { withNodeModules = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), `teardown-${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(HERE, path.join(root, TEARDOWN), { recursive: true });
  symlinkSync(path.join(ROOT, "pnpm-lock.yaml"), path.join(root, "pnpm-lock.yaml"));
  if (withNodeModules) symlinkSync(path.join(ROOT, "node_modules"), path.join(root, "node_modules"));
  return root;
}

function runScript(root, ...args) {
  return spawnSync(path.join(root, TEARDOWN, "run.sh"), [...args], {
    cwd: tmpdir(),
    encoding: "utf8",
    env: { ...process.env },
  });
}

function validate(root, file = "receipt.json") {
  return spawnSync(
    process.execPath,
    [path.join(root, TEARDOWN, "validate-receipt.mjs"), path.join(root, TEARDOWN, file)],
    { encoding: "utf8" },
  );
}

/** A measured receipt shaped like the one the planned bench.mts will print. */
function measuredReceipt() {
  const rows = REQUIRED_FIXED_INPUTS.nodeCounts.map((nodeCount, i) => ({
    nodeCount,
    links: nodeCount * REQUIRED_FIXED_INPUTS.linkOffsets,
    baselineReads: 1_000_000 * (i + 1),
    indexedReads: 100_000 * (i + 1),
    identicalRows: true,
  }));
  return {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    teardown: TEARDOWN_SLUG,
    status: "measured",
    commit: "7df0b83fa0805dd06969fe7653923fe74de6a189",
    hardware: { platform: "linux", arch: "x64", cpu: "test cpu", gpu: null },
    verdict: "reproduced",
    dependencies: { ...REQUIRED_DEPENDENCIES },
    fixedInputs: { ...REQUIRED_FIXED_INPUTS, nodeCounts: [...REQUIRED_FIXED_INPUTS.nodeCounts] },
    rows,
  };
}

/** A stand-in for bench.mts that prints whatever the test pinned in bench-output.json. */
const FAKE_BENCH = 'import { readFileSync } from "node:fs";\nprocess.stdout.write(readFileSync(new URL("./bench-output.json", import.meta.url), "utf8"));\n';

function writeFakeBench(root, output) {
  writeFileSync(path.join(root, TEARDOWN, "bench.mts"), FAKE_BENCH);
  writeFileSync(path.join(root, TEARDOWN, "bench-output.json"), canonical(output));
}

test("stdout repeats exactly and is the pinned receipt", options, () => {
  const first = spawnSync(path.join(HERE, "run.sh"), { cwd: ROOT, encoding: "utf8" });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, RECEIPT);
  const second = spawnSync(path.join(HERE, "run.sh"), { cwd: ROOT, encoding: "utf8" });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, first.stdout);
});

test("the committed stub is empty: commit, hardware and verdict are null", options, () => {
  const receipt = JSON.parse(RECEIPT);
  assert.equal(receipt.status, "empty-scaffold");
  assert.equal(receipt.commit, null);
  assert.equal(receipt.hardware, null);
  assert.equal(receipt.verdict, null);
  assert.deepEqual(receipt.rows, []);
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
    [path.join(HERE, "validate-receipt.mjs"), "--print-dependencies"],
    { encoding: "utf8" },
  );
  assert.equal(status, 0);
  assert.equal(stdout, "node=22.13.0\npnpm=10.32.1\ntsx=4.23.0\n");
});

test("reproduce fails cleanly while the receipt is the empty stub", options, (t) => {
  const root = scaffoldRoot(t, "stub");
  const { status, stdout, stderr } = runScript(root, "reproduce");
  assert.equal(status, 1);
  assert.equal(stdout, "");
  // Cleanly: the toolchain line, the byte check, one FAIL line, and nothing else.
  const lines = stderr.split("\n");
  assert.equal(lines.at(-1), "");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^\[receipt\] node v\d+\.\d+\.\d+, pnpm \d+\.\d+\.\d+, tsx 4\.23\.0$/);
  assert.equal(lines[1], "receipt.json: OK");
  assert.equal(
    lines[2],
    "[receipt] FAIL: receipt.json is an empty stub (status empty-scaffold): pin a measured receipt before reproducing",
  );
});

test("run.sh rejects an unknown mode and extra arguments cleanly", options, () => {
  const unknown = spawnSync(path.join(HERE, "run.sh"), ["bench"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(unknown.status, 1);
  assert.equal(unknown.stdout, "");
  assert.equal(unknown.stderr, "[receipt] FAIL: unknown mode 'bench'; usage: run.sh [reproduce]\n");
  const extra = spawnSync(path.join(HERE, "run.sh"), ["reproduce", "again"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(extra.status, 1);
  assert.equal(extra.stdout, "");
  assert.equal(extra.stderr, "[receipt] FAIL: usage: run.sh [reproduce]\n");
});

test("validator accepts the stub and rejects status measured with nothing pinned", options, (t) => {
  const root = scaffoldRoot(t, "measured");
  const valid = validate(root);
  assert.equal(valid.status, 0, valid.stderr);

  const receipt = JSON.parse(RECEIPT);
  receipt.status = "measured";
  writeFileSync(path.join(root, TEARDOWN, "receipt.json"), canonical(receipt));
  const invalid = validate(root);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /commit must be the full 40-hex sha the bench ran against, got null/);
  assert.match(invalid.stderr, /hardware must be an object with exactly the keys platform, arch, cpu, gpu/);
  assert.match(invalid.stderr, /verdict must be one of reproduced, not-reproduced, got null/);
  assert.match(invalid.stderr, /measured rows must cover every node count \(3\), got 0/);
});

test("validator rejects a verdict on the empty stub", options, (t) => {
  const root = scaffoldRoot(t, "stub-verdict");
  const receipt = JSON.parse(RECEIPT);
  receipt.verdict = "reproduced";
  writeFileSync(path.join(root, TEARDOWN, "receipt.json"), canonical(receipt));
  const { status, stderr } = validate(root);
  assert.equal(status, 1);
  assert.match(stderr, /verdict must be null while status is empty-scaffold, got "reproduced"/);
});

test("validator accepts a measured receipt and rejects a verdict its rows contradict", options, (t) => {
  const root = scaffoldRoot(t, "rows");
  const receipt = measuredReceipt();
  writeFileSync(path.join(root, TEARDOWN, "receipt.json"), canonical(receipt));
  const valid = validate(root);
  assert.equal(valid.status, 0, valid.stderr);

  receipt.rows[1].identicalRows = false;
  writeFileSync(path.join(root, TEARDOWN, "receipt.json"), canonical(receipt));
  const invalid = validate(root);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /verdict "reproduced" disagrees with rows/);
});

test("validator rejects a row whose links do not follow the pinned fixture", options, (t) => {
  const root = scaffoldRoot(t, "links");
  const receipt = measuredReceipt();
  receipt.rows[2].links += 1;
  writeFileSync(path.join(root, TEARDOWN, "receipt.json"), canonical(receipt));
  const { status, stderr } = validate(root);
  assert.equal(status, 1);
  assert.match(stderr, /rows\[2\]\.links must be nodeCount \* linkOffsets \(32832\), got 32833/);
});

test("validator rejects a drifted dependency pin", options, (t) => {
  const root = scaffoldRoot(t, "deps");
  const receipt = JSON.parse(RECEIPT);
  receipt.dependencies.tsx = "^4.19.0";
  writeFileSync(path.join(root, TEARDOWN, "receipt.json"), canonical(receipt));
  const { status, stderr } = validate(root);
  assert.equal(status, 1);
  assert.match(stderr, /dependency tsx must be pinned to 4\.23\.0, got "\^4\.19\.0"/);
});

test("run.sh fails and shows the row when the structure breaks", options, (t) => {
  const root = scaffoldRoot(t, "structure");
  const receipt = JSON.parse(RECEIPT);
  receipt.status = "measured";
  writeFileSync(path.join(root, TEARDOWN, "receipt.json"), canonical(receipt));
  const { status, stderr } = runScript(root);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /FAIL .*commit must be the full 40-hex sha the bench ran against, got null/);
  assert.match(stderr, /FAIL: receipt structure is invalid/);
});

test("run.sh fails when the receipt bytes differ from SHA256SUMS", options, (t) => {
  // Every field is pinned, so the structure gate passes and only the byte pin can catch this.
  const root = scaffoldRoot(t, "bytes");
  writeFileSync(path.join(root, TEARDOWN, "SHA256SUMS"), `${"0".repeat(64)}  receipt.json\n`);
  const { status, stderr } = runScript(root);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /receipt\.json: FAILED/);
  assert.match(stderr, /FAIL: receipt bytes differ from SHA256SUMS/);
  assert.doesNotMatch(stderr, /receipt structure is invalid/);
});

test("run.sh fails when only the formatting drifts", options, (t) => {
  const root = scaffoldRoot(t, "format");
  const receipt = JSON.parse(RECEIPT);
  writeFileSync(path.join(root, TEARDOWN, "receipt.json"), `${JSON.stringify(receipt, null, 4)}\n`);
  const { status, stderr } = runScript(root);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /file is not the canonical formatting/);
});

test("reproduce names the missing bench once a receipt is pinned", tsxOptions, (t) => {
  const root = scaffoldRoot(t, "no-bench", { withNodeModules: true });
  pinReceipt(root, measuredReceipt());
  const { status, stdout, stderr } = runScript(root, "reproduce");
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /FAIL: bench\.mts is missing/);
  assert.doesNotMatch(stderr, /is an empty stub/);
});

test("reproduce reruns bench.mts and prints the fresh receipt when verdict and rows match", tsxOptions, (t) => {
  const root = scaffoldRoot(t, "match", { withNodeModules: true });
  const pinned = measuredReceipt();
  pinReceipt(root, pinned);
  // The fresh run records its own commit and host; only verdict and rows are compared.
  const fresh = { ...pinned, commit: "a".repeat(39).concat("1"), hardware: { ...pinned.hardware, cpu: "other cpu" } };
  writeFakeBench(root, fresh);

  const { status, stdout, stderr } = runScript(root, "reproduce");
  assert.equal(status, 0, stderr);
  assert.equal(stdout, canonical(fresh));
  assert.match(stderr, /receipt pinned at 7df0b83fa, rerunning at unknown/);
  assert.match(stderr, /bench verdict and rows match/);
});

test("reproduce fails when the bench rows drift from the pinned receipt", tsxOptions, (t) => {
  const root = scaffoldRoot(t, "drift", { withNodeModules: true });
  const pinned = measuredReceipt();
  pinReceipt(root, pinned);
  const fresh = structuredClone(pinned);
  fresh.rows[0].indexedReads += 1;
  writeFakeBench(root, fresh);

  const { status, stdout, stderr } = runScript(root, "reproduce");
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /^-\s+"indexedReads": 100000,$/m);
  assert.match(stderr, /^\+\s+"indexedReads": 100001,$/m);
  assert.match(stderr, /FAIL: bench verdict or rows differ from/);
});
