import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { StorageManager, parseFrontmatter } from "./storage.js";

function rawMemory(id: string, created: string, updated?: string): string {
  const lines = ["---", `id: ${id}`, "category: fact", `created: ${created}`];
  if (updated) lines.push(`updated: ${updated}`);
  lines.push("tags: []", "source: test", "---", "", `body of ${id}`, "");
  return lines.join("\n");
}

test("parseFrontmatter keeps a hand-written file's age: updated falls back to created, not to now (#4080)", async () => {
  const parsed = parseFrontmatter(rawMemory("oslo", "2026-01-01T00:00:00.000Z"));
  assert.ok(parsed);
  assert.equal(parsed.frontmatter.updated, "2026-01-01T00:00:00.000Z");
  // A file that carries both lines is untouched.
  const dated = parseFrontmatter(rawMemory("paris", "2026-02-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z"));
  assert.ok(dated);
  assert.equal(dated.frontmatter.updated, "2026-08-01T00:00:00.000Z");
});

test("a memory without an updated line sorts by its created age in recall order (#4080)", () => {
  const cities: Array<[string, string, string | undefined]> = [
    ["paris", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z"],
    ["delhi", "2026-03-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z"],
    ["turin", "2026-04-01T00:00:00.000Z", "2026-04-01T00:00:00.000Z"],
    ["quito", "2026-05-01T00:00:00.000Z", "2026-05-01T00:00:00.000Z"],
    ["accra", "2026-06-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z"],
    ["kyoto", "2026-07-01T00:00:00.000Z", "2026-07-01T00:00:00.000Z"],
    ["lima", "2026-08-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z"],
    // The oldest, written by another tool without an `updated` line.
    ["oslo", "2026-01-01T00:00:00.000Z", undefined],
  ];
  const parsed = cities.map(([id, created, updated]) => ({
    id,
    frontmatter: parseFrontmatter(rawMemory(id, created, updated))!.frontmatter,
  }));
  const newestFirst = [...parsed].sort((a, b) => (a.frontmatter.updated < b.frontmatter.updated ? 1 : -1));
  // Oslo must stay the oldest: before the fix the parser stamped its `updated` with the
  // current time on every read, so it sorted first.
  assert.equal(newestFirst[newestFirst.length - 1]!.id, "oslo");
  assert.equal(newestFirst[0]!.id, "lima");
});

test("cleanExpiredCommitments ages a fulfilled commitment that has no updated line by its created date (#4080)", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "remnic-updated-fallback-"));
  try {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();

    const old = await storage.writeMemory("fact", "an old promise, fulfilled long ago", { source: "test" });
    const recent = await storage.writeMemory("fact", "a fresh promise, fulfilled today", { source: "test" });
    // SAFETY: tuple rows pair each memory id (optional in the type, asserted below) with its backdated ISO timestamp.
    for (const [id, created] of [
      [old.id, "2026-01-01T00:00:00.000Z"],
      [recent.id, new Date().toISOString()],
    ] as Array<[string | undefined, string]>) {
      assert.ok(id);
      const memory = await storage.getMemoryById(id);
      assert.ok(memory);
      const lines = fs.readFileSync(memory.path, "utf8").split("\n");
      const rewritten = lines
        .filter((line) => !line.startsWith("updated:"))
        .map((line) => (line.startsWith("created:") ? `created: ${created}` : line))
        .join("\n");
      fs.writeFileSync(memory.path, rewritten);
      const current = await storage.getMemoryById(id);
      assert.ok(current);
      assert.equal(
        await storage.writeMemoryFrontmatter(current, { category: "commitment", tags: ["fulfilled"] }),
        true
      );
      // writeMemoryFrontmatter re-stamps `updated`; strip it again so the file stays hand-written.
      const text = fs.readFileSync(memory.path, "utf8");
      fs.writeFileSync(
        memory.path,
        text
          .split("\n")
          .filter((line) => !line.startsWith("updated:"))
          .join("\n")
      );
    }

    // A fulfilled commitment from January is thirty days past a 30-day decay window once its
    // age comes from `created`; before the fix it counted as just-written and survived forever.
    const deleted = await storage.cleanExpiredCommitments(30);
    const deletedIds = deleted.map((memory) => memory.frontmatter.id);
    assert.deepEqual(deletedIds, [old.id]);
    assert.ok(await storage.getMemoryById(recent.id!));
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("a quoted created line stays a parseable updated fallback: Date.parse never sees the quotes (#4080)", () => {
  // SAFETY: tuple rows pair each memory id with its YAML-quoted created scalar.
  for (const [id, created] of [
    ["oslo", '"2026-01-01T00:00:00.000Z"'],
    ["turin", "'2026-04-01T00:00:00.000Z'"],
  ] as Array<[string, string]>) {
    const parsed = parseFrontmatter(rawMemory(id, created));
    assert.ok(parsed);
    const decoded = created.slice(1, -1);
    assert.equal(parsed.frontmatter.updated, decoded);
    assert.ok(Number.isFinite(Date.parse(parsed.frontmatter.updated)), `${id} updated must parse`);
  }
  // An explicit updated line still wins, quoted or not.
  const dated = parseFrontmatter(rawMemory("paris", "2026-01-01T00:00:00.000Z", '"2026-08-01T00:00:00.000Z"'));
  assert.ok(dated);
  assert.equal(dated.frontmatter.updated, "2026-08-01T00:00:00.000Z");
});
