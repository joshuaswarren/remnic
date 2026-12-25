import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createProjectedPathResolver, resolveProjectedMemoryPath } from "./projected-memory-path.js";

test("the batch resolver answers like the single-path check, escapes included", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "remnic-projected-path-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const memoryDir = path.join(base, "memory");
  const outside = path.join(base, "outside");
  await mkdir(path.join(memoryDir, "facts", "2026-01-01"), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(memoryDir, "facts", "2026-01-01", "plain.md"), "x");
  await writeFile(path.join(outside, "secret.md"), "x");
  const link = (target: string, name: string) => symlink(target, path.join(memoryDir, name));
  await link(path.join(outside, "secret.md"), "facts/file-out.md");
  await link(path.join(memoryDir, "facts", "2026-01-01", "plain.md"), "facts/file-in.md");
  await link(path.join(base, "nowhere.md"), "facts/dangling.md");
  await link(outside, "folder-out");
  await link(path.join(memoryDir, "facts"), "folder-in");
  await symlink(memoryDir, path.join(base, "memory-link"));

  const relatives = [
    "facts/2026-01-01/plain.md", "facts/2026-01-01/missing.md", "facts/no-such-day/missing.md",
    "facts/file-out.md", "facts/file-in.md", "facts/dangling.md",
    "folder-out/secret.md", "folder-out/missing.md", "folder-in/2026-01-01/plain.md",
    "facts/2026-01-01/plain.md/below-a-file.md", "../outside/secret.md", "facts/../../outside/secret.md",
    "facts/../facts/2026-01-01/plain.md", "..", ".", "", path.join(outside, "secret.md"),
  ];
  for (const dir of [memoryDir, path.join(base, "memory-link"), path.join(base, "no-memory")]) {
    const resolve = createProjectedPathResolver(dir);
    // Twice: the second pass is answered from the remembered folders.
    for (const relative of [...relatives, ...relatives]) {
      assert.equal(resolve(relative), resolveProjectedMemoryPath(dir, relative), `${path.basename(dir)}: ${relative}`);
    }
  }
  const resolve = createProjectedPathResolver(memoryDir);
  assert.equal(resolve("facts/file-out.md"), null);
  assert.equal(resolve("folder-out/secret.md"), null);
  assert.equal(resolve("../outside/secret.md"), null);
});
