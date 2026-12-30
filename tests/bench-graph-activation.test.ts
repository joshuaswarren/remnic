// Runs the teardown #3 harness and its repro script the way a reader would.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPEATABLE = /^(?:budget|map-ops|accuracy|results-sha256) /;

function runHarness(...flags: string[]) {
  const args = ["--conditions=remnic-source", "--import", "tsx"];
  args.push("packages/remnic-core/scripts/bench-graph-activation.ts", "--nodes=600", "--reps=1", ...flags);
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8" });
  const lines = stdout.split("\n");
  return { status, stderr, lines, repeatable: lines.filter((line) => REPEATABLE.test(line)) };
}

test("the ablation reports work, accuracy, memory and time for both kernels, and its evidence repeats", () => {
  const first = runHarness();
  assert.equal(first.status, 0, first.stderr);
  for (const corpus of ["hub", "sparse"]) {
    const line = (metric: string) => first.lines.find((l) => l.startsWith(`${metric} corpus=${corpus} `)) ?? "";
    assert.match(line("map-ops"), / legacy=[1-9]\d* fast=0$/);
    assert.match(line("accuracy"), / results=([1-9]\d*) identical=\1$/);
    assert.match(line("results-sha256"), / legacy=([0-9a-f]{64}) fast=\1$/);
    const memory = / legacy=(\d+) fast=(\d+)$/.exec(line("memory-bytes-per-query"));
    assert.ok(memory && Number(memory[1]) > Number(memory[2]), "path-keyed Maps allocate more than flat buffers");
    assert.match(line("timing-ms-per-query"), / legacy=\d+\.\d+ fast=\d+\.\d+$/);
  }
  assert.deepEqual(runHarness().repeatable, first.repeatable);
});

test("--variant=fast turns the ablation off and leaves the shipped kernel's results unchanged", () => {
  const both = runHarness();
  const fast = runHarness("--variant=fast");
  assert.equal(fast.status, 0, fast.stderr);
  assert.equal(fast.lines.some((line) => line.includes("legacy=")), false);
  const digests = (lines: string[]) =>
    lines.filter((line) => line.startsWith("results-sha256 ")).map((line) => line.split("fast=")[1]);
  assert.equal(digests(fast.lines).length, 2);
  assert.deepEqual(digests(fast.lines), digests(both.lines));
});

test("mistyped flags fail instead of running a different experiment", () => {
  assert.notEqual(runHarness("--variant=quick").status, 0);
  assert.notEqual(runHarness("--varient=fast").status, 0);
  const script = spawnSync("bash", ["scripts/repro-teardown-3-graph-pagerank.sh", "--variant=quick"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(script.status, 2);
  assert.match(script.stderr, /Usage:/);
});
