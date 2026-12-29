// Runs scripts/check-teardown-scripts.mjs against synthetic checkouts and
// asserts the exit code and the message a contributor would see.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CHECK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "check-teardown-scripts.mjs");
const REPRO = "scripts/repro-teardown-1-demo.sh";
const TEARDOWN = { "teardowns/2026-01-01-demo.md": `Run \`./${REPRO}\`.\n` };
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };

function check(t, files, mode = 0o755) {
  const root = mkdtempSync(path.join(tmpdir(), "teardown-scripts-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, { mode });
  }
  const run = spawnSync(process.execPath, [CHECK], { cwd: root, encoding: "utf8" });
  return { status: run.status, output: run.stdout + run.stderr };
}

test("passes when stdout repeats, even if stderr does not", options, (t) => {
  const { status, output } = check(t, {
    ...TEARDOWN,
    [REPRO]: "#!/bin/sh\necho stable\necho $$ >&2\n",
  });
  assert.equal(status, 0, output);
  assert.match(output, /PASS scripts\/repro-teardown-1-demo\.sh/);
});

test("fails when a teardown's script is missing", options, (t) => {
  const { status, output } = check(t, TEARDOWN);
  assert.equal(status, 1);
  assert.match(output, /FAIL scripts\/repro-teardown-1-demo\.sh: missing, named by teardowns\/2026-01-01-demo\.md/);
});

test("fails when a teardown names no script", options, (t) => {
  const { status, output } = check(t, { "teardowns/2026-01-01-demo.md": "No repro.\n" });
  assert.equal(status, 1);
  assert.match(output, /FAIL teardowns\/2026-01-01-demo\.md: names no scripts\/repro-teardown-/);
});

test("fails when a script errors, and still runs the others", options, (t) => {
  const { status, output } = check(t, {
    ...TEARDOWN,
    [REPRO]: "#!/bin/sh\necho broken >&2\nexit 3\n",
    "docs/teardowns/ok.py": "#!/usr/bin/env python3\nprint('ok')\n",
  });
  assert.equal(status, 1);
  assert.match(output, /broken/);
  assert.match(output, /FAIL scripts\/repro-teardown-1-demo\.sh: exited 3/);
  assert.match(output, /PASS docs\/teardowns\/ok\.py/);
});

test("fails when a script cannot be executed", options, (t) => {
  const { status, output } = check(t, { ...TEARDOWN, [REPRO]: "#!/bin/sh\necho hi\n" }, 0o644);
  assert.equal(status, 1);
  assert.match(output, /FAIL scripts\/repro-teardown-1-demo\.sh: .*EACCES/);
});

test("fails when the second run prints different output", options, (t) => {
  const { status, output } = check(t, {
    ...TEARDOWN,
    [REPRO]: "#!/bin/sh\necho same\necho pid $$\n",
  });
  assert.equal(status, 1);
  assert.match(output, /FAIL scripts\/repro-teardown-1-demo\.sh: stdout differs on the second run at line 2/);
});

test("runs a repro script that no teardown names", options, (t) => {
  const { status, output } = check(t, { "scripts/repro-teardown-2-uncited.sh": "#!/bin/sh\nexit 3\n" });
  assert.equal(status, 1);
  assert.match(output, /FAIL scripts\/repro-teardown-2-uncited\.sh: exited 3/);
});

test("fails when there are no teardowns to check", options, (t) => {
  const { status, output } = check(t, { "teardowns/README.md": "Index\n", "teardowns/TEMPLATE.md": "{{N}}\n" });
  assert.equal(status, 1);
  assert.match(output, /FAIL no teardown scripts found/);
});
