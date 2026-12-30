import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../teardowns/sparse-kv-dflash2/", import.meta.url));
const options = { skip: process.platform === "win32" ? "POSIX executable" : false };

function replay(dir) {
  return spawnSync(path.join(dir, "run.py"), [], { encoding: "utf8", cwd: tmpdir() });
}

test("sparse KV: offline replay reproduces the published numbers, including the failed verdict", options, () => {
  const result = replay(source);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, readFileSync(path.join(source, "receipts.log"), "utf8"));
  assert.match(result.stdout, /archived PR #625 .*identical=14\/16 verdict=FAIL/);
});

for (const file of ["receipt.json", "gemma4.json"]) {
  test(`sparse KV: fails on byte drift in ${file} even if the JSON is equivalent`, options, (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "sparse-kv-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    cpSync(source, dir, { recursive: true });
    appendFileSync(path.join(dir, file), "\n");
    const result = replay(dir);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`${file}: expected SHA-256`), result.stderr);
  });
}
