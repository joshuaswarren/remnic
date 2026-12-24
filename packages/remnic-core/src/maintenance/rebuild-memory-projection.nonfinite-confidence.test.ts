/**
 * A memory file whose `confidence` frontmatter is non-numeric (for example the
 * literal `NaN`) must not abort the whole projection rebuild with
 * `NOT NULL constraint failed: memory_current.confidence`.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { rebuildMemoryProjection } from "./rebuild-memory-projection.js";

const FIXED_NOW = "2026-06-01T00:00:00.000Z";

function fact(id: string, confidenceLine: string): string {
  return (
    `---\nid: ${id}\ncategory: fact\n${confidenceLine}` +
    `created: 2026-01-01T00:00:00.000Z\nupdated: 2026-01-01T00:00:00.000Z\n` +
    `status: active\nsource: synthetic\n---\n\nbody of ${id}\n`
  );
}

test("projection rebuild tolerates non-finite confidence values", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-proj-nan-"));
  try {
    const dir = path.join(memoryDir, "facts", "2026-01-01");
    await mkdir(dir, { recursive: true });
    const cases: Array<[string, string]> = [
      ["fact-1767225600000-aaaa", "confidence: 0.5\n"],
      ["fact-1767225600000-bbbb", "confidence: NaN\n"],
      ["fact-1767225600000-cccc", "confidence: not-a-number\n"],
      ["fact-1767225600000-dddd", ""],
    ];
    for (const [id, line] of cases) {
      await writeFile(path.join(dir, `${id}.md`), fact(id, line));
    }
    const result = await rebuildMemoryProjection({
      memoryDir,
      dryRun: false,
      now: new Date(FIXED_NOW),
    });
    assert.equal(result.currentRows, cases.length);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
