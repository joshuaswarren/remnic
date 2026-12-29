import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { isGenericRecallExcludedPath, rememberedGenericRecallExclusions } from "./generic-recall-paths.js";

// #4025: the answers of isGenericRecallExcludedPath are remembered. These tests
// ask every question twice and in mixed order, so a remembered answer that
// belongs to another policy, source or working directory would show.

test("a remembered answer is not reused for another memory root", () => {
  const digest = "/store/facts/project/activity/2026-01-01.md";
  const store = { memoryDir: "/store" };
  const project = { memoryDir: "/store/facts/project" };
  for (let round = 0; round < 2; round += 1) {
    assert.equal(isGenericRecallExcludedPath(digest, store, "qmd"), false, "nested below a category of /store");
    assert.equal(isGenericRecallExcludedPath(digest, project, "qmd"), true, "the top-level digest of the project root");
  }
});

test("a remembered answer is not reused for another source or collection", () => {
  const hit = "facts/activity/2026-01-01.md";
  const factsCollection = { memoryDir: "/store", qmdCollection: "facts" };
  const otherCollection = { memoryDir: "/store", qmdCollection: "memories" };
  for (let round = 0; round < 2; round += 1) {
    assert.equal(isGenericRecallExcludedPath(hit, factsCollection, "qmd"), true, "a digest in the collection named facts");
    assert.equal(isGenericRecallExcludedPath(hit, factsCollection, "filesystem"), false, "a memory in the facts folder");
    assert.equal(isGenericRecallExcludedPath(hit, otherCollection, "qmd"), false, "a memory in the facts folder");
    assert.equal(
      isGenericRecallExcludedPath(hit, { memoryDir: "/store", qmdColdCollection: "facts" }, "qmd"),
      true,
      "a digest in the cold collection named facts",
    );
    assert.equal(isGenericRecallExcludedPath(hit, { memoryDir: "/store" }, "qmd"), false, "no collection is named facts");
    assert.equal(
      isGenericRecallExcludedPath(hit, { ...otherCollection, requestedCollection: "facts" }, "qmd"),
      true,
      "the caller named facts as its collection",
    );
  }
});

test("an empty and a missing policy value give the same answer", () => {
  const archived = "archive/2026/fact-1.md";
  const digest = "activity/2026-01-01.md";
  for (const policy of [{}, { memoryDir: "", qmdCollection: "", qmdColdCollection: "", requestedCollection: "" }]) {
    assert.equal(isGenericRecallExcludedPath(archived, policy), true);
    assert.equal(isGenericRecallExcludedPath(digest, policy), true);
    assert.equal(isGenericRecallExcludedPath("facts/2026-01-01/fact-1.md", policy), false);
  }
});

test("a remembered answer is not reused after the working directory changed", async (t) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "remnic-recall-path-answers-")));
  const before = process.cwd();
  t.after(async () => {
    process.chdir(before);
    await rm(base, { recursive: true, force: true });
  });
  // The store is named like a category, so the leading segment is never taken for a collection.
  const memoryDir = path.join(base, "facts");
  await mkdir(memoryDir);
  await mkdir(path.join(base, "elsewhere"));
  // Relative to `base` this is the profile of the store. Relative to another directory it is not.
  const relative = "facts/profile.md";
  for (let round = 0; round < 2; round += 1) {
    process.chdir(base);
    assert.equal(isGenericRecallExcludedPath(relative, { memoryDir }), true);
    process.chdir(path.join(base, "elsewhere"));
    assert.equal(isGenericRecallExcludedPath(relative, { memoryDir }), false);
  }
});

test("a working directory that cannot be read fails only the paths that need it", (t) => {
  // Resolved first: on Windows a rooted path without a drive letter needs the working directory for its drive.
  const root = path.resolve("/removed-cwd-store");
  // What Node does when the working directory was removed before the process first read it.
  t.mock.method(process, "cwd", () => {
    throw Object.assign(new Error("ENOENT: no such file or directory, uv_cwd"), { code: "ENOENT" });
  });
  const policy = { memoryDir: root };
  for (let round = 0; round < 2; round += 1) {
    assert.equal(isGenericRecallExcludedPath(path.join(root, "facts", "2026-01-01", "fact-1.md"), policy, "qmd"), false);
    assert.equal(isGenericRecallExcludedPath(path.join(root, "activity", "2026-01-01.md"), policy, "qmd"), true);
    assert.throws(() => isGenericRecallExcludedPath("facts/2026-01-01/fact-1.md", policy), { code: "ENOENT" });
  }
});

test("the remembered answers stay within their bounds", () => {
  const policy = { memoryDir: "/bounded-store" };
  for (let index = 0; index < 20; index += 1) {
    isGenericRecallExcludedPath("/bounded-store/facts/a.md", { ...policy, requestedCollection: `collection-${index}` }, "qmd");
  }
  assert.equal(rememberedGenericRecallExclusions(), 8, "one answer each for the eight newest policies");

  for (let index = 0; index < 40_000; index += 1) {
    isGenericRecallExcludedPath(`/bounded-store/facts/2026-01-01/fact-${index}.md`, policy, "qmd");
  }
  assert.ok(rememberedGenericRecallExclusions() <= 16_384 + 7, `${rememberedGenericRecallExclusions()} answers are remembered`);
  assert.equal(isGenericRecallExcludedPath("/bounded-store/facts/2026-01-01/fact-7.md", policy, "qmd"), false);
  assert.equal(isGenericRecallExcludedPath("/bounded-store/activity/2026-01-01.md", policy, "qmd"), true);
});
