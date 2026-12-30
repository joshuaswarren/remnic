import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../docs/teardowns/sparse-kv-dflash2/", import.meta.url));
const pins = readFileSync(path.join(source, "SHA256SUMS"), "utf8").trimEnd().split("\n").map((line) => line.split("  ")[1]);
const options = { skip: process.platform === "win32" ? "POSIX executable" : false };

function replay(dir, ...args) {
  return spawnSync(path.join(dir, "run.py"), args, { encoding: "utf8", cwd: tmpdir() });
}

test("sparse KV: offline replay reproduces the published numbers, including the failed verdict", options, () => {
  const result = replay(source);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, readFileSync(path.join(source, "receipts.log"), "utf8"));
  assert.match(result.stdout, /upstream combined run=52656198707 .*identical=14\/16 .*verdict=FAIL/);
  assert.match(result.stdout, /upstream combined run=52682493668 .*identical=16\/16 .*verdict=PASS/);
});

test("sparse KV: --variant replays one arm of the fixed-budget ablation against stock", options, () => {
  const pinned = readFileSync(path.join(source, "receipts.log"), "utf8");
  assert.equal(replay(source, "--variant=both").stdout, pinned);

  const dflash2 = replay(source, "--variant=dflash2");
  assert.equal(dflash2.status, 0, dflash2.stderr);
  assert.equal(dflash2.stdout, pinned.replace(/^\[receipt\] (?:upstream )?lease-only .*\n/gm, ""));

  const lease = replay(source, "--variant=lease");
  assert.equal(lease.status, 0, lease.stderr);
  assert.match(lease.stdout, /^\[receipt\] stock evaluated=3072 generated=128 /m);
  assert.match(lease.stdout, /^\[receipt\] lease-only evaluated=2048 generated=128 identical=4\/4 /m);
  assert.match(lease.stdout, /lease-only\/stock unpaired=0\.569x/);
  assert.match(lease.stdout, /^\[receipt\] upstream lease-only run=52682493668 .*verdict=PASS$/m);
  assert.doesNotMatch(lease.stdout, /DFlash2|combined/);
});

test("sparse KV: rejects an unknown variant and a lease-only arm the original workload lacks", options, () => {
  for (const args of [["--variant=legacy"], ["--live", tmpdir(), "--original", "--variant=lease"]]) {
    const result = replay(source, ...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
  }
});

test("sparse KV: SHA256SUMS pins every receipt file", () => {
  const files = readdirSync(source, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(source, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .filter((file) => !["README.md", "SHA256SUMS", "run.py"].includes(file));
  assert.deepEqual([...pins].sort(), files.sort());
});

for (const file of pins.filter((name) => name !== "receipts.log")) {
  test(`sparse KV: fails on byte drift in ${file} even if the JSON is equivalent`, options, (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "sparse-kv-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    cpSync(source, dir, { recursive: true });
    appendFileSync(path.join(dir, file), "\n");
    const result = replay(dir);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`${path.basename(file)}: expected SHA-256`), result.stderr);
  });
}
