// Runs docs/teardowns/mmr-token-cache/run.sh in a synthetic checkout whose `node`
// replays chosen bench output and whose `git` and `curl` serve chosen kernels. CI runs
// the real script in the teardown-scripts workflow.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEARDOWN = "docs/teardowns/mmr-token-cache";
const PINNED = readFileSync(path.join(ROOT, TEARDOWN, "receipts.log"), "utf8");
/** What bench.mts printed in the pinned run, without run.sh's framing. */
const BENCH = PINNED.replace(/^\[receipt\] /gm, "").replace(/^kernels .*\n/, "");
const [, BEFORE_BLOB] = readFileSync(path.join(ROOT, TEARDOWN, "run.sh"), "utf8").match(
  /^BEFORE_BLOB="(\w{40})"$/m,
);
const [, AFTER_BLOB] = readFileSync(path.join(ROOT, TEARDOWN, "run.sh"), "utf8").match(
  /^AFTER_BLOB="(\w{40})"$/m,
);
const options = { skip: process.platform === "win32" ? "POSIX scripts" : false };

/** `hasCommits: false` is a shallow clone. `blob` overrides the hash of both kernels. */
function replay(t, { bench = BENCH, hasCommits = true, online = true, blob } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "teardown-mmr-cache-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(ROOT, TEARDOWN), path.join(root, TEARDOWN), { recursive: true });
  const executable = (file, body) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  writeFileSync(path.join(root, "bench.out"), bench);
  executable("node_modules/.bin/tsx", "exit 0");
  executable("bin/node", `[ "$1" = --version ] && echo v0 || cat "${root}/bench.out"`);
  executable("bin/curl", `echo "$*" >> "${root}/curl.log"; exit ${online ? 0 : 22}`);
  executable(
    "bin/git",
    `case "$1 $2" in
      show*) exit ${hasCommits ? 0 : 128} ;;
      hash-object*before.mts) echo ${blob ?? BEFORE_BLOB} ;;
      hash-object*after.mts) echo ${blob ?? AFTER_BLOB} ;;
      *) echo 0000000 ;;
    esac`,
  );
  const { status, stdout, stderr } = spawnSync(path.join(root, TEARDOWN, "run.sh"), {
    cwd: tmpdir(),
    encoding: "utf8",
    env: { ...process.env, PATH: `${path.join(root, "bin")}:${process.env.PATH}` },
  });
  const downloads = () => readFileSync(path.join(root, "curl.log"), "utf8");
  return { status, stdout, stderr, downloads };
}

test("prints exactly the pinned log when the counts match", options, (t) => {
  const { status, stdout, stderr } = replay(t);
  assert.equal(status, 0, stderr);
  assert.equal(stdout, PINNED);
});

test("fails and shows the line when a count differs from the pin", options, (t) => {
  const { status, stderr } = replay(t, { bench: BENCH.replace(/hash-calls=\d+/, "hash-calls=1") });
  assert.equal(status, 1);
  assert.match(stderr, /^\+\[receipt\] real pool=2 version=before hash-calls=1 /m);
  assert.match(stderr, /FAIL: results differ from /);
});

test("downloads both kernels at their pinned commits in a shallow clone", options, (t) => {
  const { status, stderr, downloads } = replay(t, { hasCommits: false });
  assert.equal(status, 0, stderr);
  const [, before, after] = PINNED.match(/^\[receipt\] kernels before=(\w{40}) after=(\w{40})$/m);
  assert.match(downloads(), new RegExp(`/${before}/packages/remnic-core/src/recall-mmr\\.ts\n`));
  assert.match(downloads(), new RegExp(`/${after}/packages/remnic-core/src/recall-mmr\\.ts\n`));
});

test("fails when a kernel can be neither read nor downloaded", options, (t) => {
  const { status, stdout, stderr } = replay(t, { hasCommits: false, online: false });
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /FAIL: cannot read .*recall-mmr\.ts at \w{40} from git or GitHub/);
});

test("fails when a kernel is not the pinned blob", options, (t) => {
  const { status, stdout, stderr } = replay(t, { blob: "0".repeat(40) });
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /FAIL: .*recall-mmr\.ts at \w{40} is not blob \w{40}/);
});
