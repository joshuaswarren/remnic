// Runs scripts/publish-teardown.sh in a throwaway repository with a local bare
// remote and asserts what reaches that remote. No PR is opened.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const SCRIPT = path.resolve("scripts/publish-teardown.sh");
const options = { skip: process.platform === "linux" ? false : "needs bash 4+ and GNU date" };
const README = "# Teardowns\n\n## Index\n\n| # | Date | Teardown | Repro script |\n| --- | --- | --- | --- |\n";

const env = { ...process.env, REMNIC_PUBLISH_SKIP_PR: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "REMNIC_TEARDOWN_BASE_BRANCH"]) delete env[key];
for (const role of ["AUTHOR", "COMMITTER"]) {
  env[`GIT_${role}_NAME`] = "Test";
  env[`GIT_${role}_EMAIL`] = "test@example.com";
}

function git(cwd, ...args) {
  const run = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

function write(root, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    if (/\.(?:sh|py)$/.test(name)) chmodSync(file, 0o755);
  }
}

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "publish-teardown-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = path.join(dir, "remote.git");
  const root = path.join(dir, "work");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  git(dir, "init", "-q", "-b", "main", root);
  write(root, { "teardowns/README.md": README });
  copyFileSync(SCRIPT, path.join(root, "publish.sh"));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "origin", "main");
  return { dir, remote, root };
}

function teardown(n, slug, receipts = "See #1.") {
  const script = `scripts/repro-teardown-${n}-${slug}.sh`;
  const sections = { Claim: "c", Scope: "s", "Audit log (primary sources)": "a", Method: "m", Receipts: receipts };
  const body = Object.entries({ ...sections, honest_negative_results: "n", Reproduce: `\`./${script}\`` })
    .map(([heading, text]) => `## ${heading}\n\n${text}\n`)
    .join("\n");
  return {
    [`teardowns/2026-01-0${n}-${slug}.md`]: `# Teardown #${n} — ${slug}\n\n${body}`,
    [script]: "#!/bin/sh\necho ok\n",
  };
}

function publish(root, n, slug, ...flags) {
  const args = ["publish.sh", ...flags, `teardowns/2026-01-0${n}-${slug}.md`];
  const run = spawnSync("bash", args, { cwd: root, env, encoding: "utf8" });
  return { status: run.status, output: run.stdout + run.stderr };
}

const pushedFiles = (remote, branch) => git(remote, "ls-tree", "-r", "--name-only", branch).split("\n");

test("pushes every evidence file and nothing unrelated", options, (t) => {
  const { remote, root } = setup(t);
  const evidence = {
    "teardowns/2026-01-01-demo.receipts.log": "ok\n",
    "teardowns/2026-01-01-demo.eval.json": "{}\n",
    "teardowns/shared.log": "linked\n",
    "teardowns/demo/run.sh": "#!/bin/sh\n",
    "teardowns/demo/corpus.txt": "not linked, read by run.sh\n",
    "scripts/repro-teardown-1-demo.measure.mts": "export {};\n",
  };
  const files = { ...teardown(1, "demo", "[run](./demo/run.sh) [log](shared.log) [index](./README.md)"), ...evidence };
  write(root, { ...files, "teardowns/unrelated.txt": "draft\n" });

  const { status, output } = publish(root, 1, "demo");
  assert.equal(status, 0, output);
  const expected = [...Object.keys(files), "publish.sh", "teardowns/README.md"].sort();
  assert.deepEqual(pushedFiles(remote, "teardown/1-demo").sort(), expected);
});

test("refuses a link to a file that does not exist", options, (t) => {
  const { root } = setup(t);
  write(root, teardown(1, "demo", "[log](./missing.log)"));
  const { status, output } = publish(root, 1, "demo", "--check");
  assert.equal(status, 1, output);
  assert.match(output, /linked file does not exist: teardowns\/missing\.log/);
});

test("adds linked files outside teardowns/ only when they are not committed", options, (t) => {
  const { remote, root } = setup(t);
  write(root, { "docs/shared.txt": "committed\n" });
  git(root, "add", "docs");
  git(root, "commit", "-qm", "shared");
  git(root, "push", "-q", "origin", "main");
  const links = "[a](../docs/shared.txt) [b](../docs/new.txt) [c](./notes.md) [d](../docs/staged.txt)";
  write(root, { ...teardown(1, "demo", links), "docs/new.txt": "new\n", "teardowns/notes.md": "new\n" });
  write(root, { "docs/shared.txt": "unrelated edit\n", "docs/staged.txt": "staged, not committed\n" });
  git(root, "add", "docs/staged.txt");

  const { status, output } = publish(root, 1, "demo");
  assert.equal(status, 0, output);
  const pushed = pushedFiles(remote, "teardown/1-demo");
  for (const file of ["docs/new.txt", "docs/staged.txt", "teardowns/notes.md"]) {
    assert.ok(pushed.includes(file), `${file} missing from:\n${pushed.join("\n")}`);
  }
  assert.equal(git(remote, "show", "teardown/1-demo:docs/shared.txt"), "committed");
});

test("refuses a link that leaves the repository", options, (t) => {
  const { dir, root } = setup(t);
  write(dir, { "private.txt": "x\n" });
  write(root, teardown(1, "demo", "[log](../../private.txt)"));
  const { status, output } = publish(root, 1, "demo", "--check");
  assert.equal(status, 1, output);
  assert.match(output, /linked file is outside the repository/);
});

test("a dot link never stages unrelated files", options, (t) => {
  for (const [link, status] of [["..", 1], [".", 0], ["././TEMPLATE.md", 0], ["././shared.log", 0]]) {
    const { remote, root } = setup(t);
    const unrelated = { "private.txt": "x\n", "teardowns/draft.txt": "x\n" };
    const linked = { "teardowns/TEMPLATE.md": "x\n", "teardowns/shared.log": "x\n" };
    write(root, { ...teardown(1, "demo", `[dir](${link})`), ...unrelated, ...linked });
    const run = publish(root, 1, "demo");
    assert.equal(run.status, status, run.output);
    if (status) continue;
    const pushed = pushedFiles(remote, "teardown/1-demo");
    assert.ok(!pushed.includes("private.txt") && !pushed.includes("teardowns/draft.txt"), pushed.join("\n"));
  }
});

test("pushes from a clone that has no local main", options, (t) => {
  const { dir, remote, root } = setup(t);
  git(root, "push", "-q", "origin", "main:feature");
  const clone = path.join(dir, "clone");
  git(dir, "clone", "-q", "--single-branch", "-b", "feature", remote, clone);
  write(clone, teardown(1, "demo"));
  const { status, output } = publish(clone, 1, "demo");
  assert.equal(status, 0, output);
  assert.equal(git(remote, "rev-parse", "feature"), git(clone, "rev-parse", "HEAD"));
});

test("fails when the base branch cannot be fetched", options, (t) => {
  const { dir, root } = setup(t);
  git(root, "remote", "set-url", "origin", path.join(dir, "gone.git"));
  write(root, teardown(1, "demo"));
  const { status, output } = publish(root, 1, "demo");
  assert.equal(status, 1, output);
  assert.match(output, /cannot fetch main from origin; nothing was pushed/);
});

test("refuses to add a teardown to another teardown's branch", options, (t) => {
  const { remote, root } = setup(t);
  write(root, teardown(1, "demo"));
  assert.equal(publish(root, 1, "demo").status, 0);
  const pushed = git(remote, "rev-parse", "teardown/1-demo");
  write(root, teardown(2, "next"));

  const { status, output } = publish(root, 2, "next");
  assert.equal(status, 1, output);
  assert.match(output, /on teardown\/1-demo, which belongs to another teardown/);
  assert.equal(git(remote, "rev-parse", "teardown/1-demo"), pushed);
  assert.equal(git(root, "diff", "--name-only"), "", "the index must be untouched");

  const again = publish(root, 1, "demo");
  assert.equal(again.status, 0, again.output);
});

test("never hands out or accepts a number the README already uses", options, (t) => {
  const { root } = setup(t);
  const rows = "| 1 | 2026-01-01 | [a](./a.md) | `a.sh` |\n| 4 | 2026-01-01 | [b](./b.md) | `b.sh` |\n";
  const reserved = README.replace("## Index", "Teardown #5: [candidate](https://example.com), scaffolded.\n\n## Index");
  write(root, { "teardowns/README.md": reserved + rows, "teardowns/TEMPLATE.md": "# Teardown #{{N}}\n" });

  const scaffold = spawnSync("bash", ["publish.sh", "--new", "next"], { cwd: root, env, encoding: "utf8" });
  assert.match(scaffold.stdout, /teardown #6\)/, scaffold.stderr);

  for (const [n, status] of [[3, 0], [4, 1], [5, 1]]) {
    write(root, teardown(n, "demo"));
    const run = publish(root, n, "demo", "--check");
    assert.equal(run.status, status, run.output);
    if (status) assert.match(run.output, new RegExp(`#${n} is already used`));
  }

  const [name, body] = Object.entries(teardown(4, "demo"))[0];
  write(root, { [name]: body.replace("#4", "#04") });
  assert.equal(publish(root, 4, "demo", "--check").status, 1, "a leading zero must not hide a used number");
});
