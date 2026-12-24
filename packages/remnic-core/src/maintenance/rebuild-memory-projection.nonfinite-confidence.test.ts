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
import { openProjectionReadonly } from "../memory-projection-store.js";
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
      ["fact-1767225600000-eeee", "confidence: NaN\nconfidenceTier: speculative\n"],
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
    // The stored pair must stay consistent: a substituted 0.8 carries the implied tier, not the
    // speculative tier confidenceTier(NaN) would have produced.
    const db = openProjectionReadonly(memoryDir);
    assert.ok(db, "projection opens");
    try {
      // SAFETY: memory_current is written by this rebuild with NOT NULL confidence
      // and confidence_tier columns; the SELECT reads back those columns plus memory_id.
      const rows = db
        .prepare("SELECT memory_id, confidence, confidence_tier FROM memory_current")
        .all() as Array<{ memory_id: string; confidence: number; confidence_tier: string }>;
      const byId = new Map(rows.map((row) => [row.memory_id, row]));
      assert.deepEqual(byId.get("fact-1767225600000-aaaa"), {
        memory_id: "fact-1767225600000-aaaa",
        confidence: 0.5,
        confidence_tier: "inferred",
      });
      for (const id of [
        "fact-1767225600000-bbbb",
        "fact-1767225600000-cccc",
        "fact-1767225600000-dddd",
        "fact-1767225600000-eeee",
      ]) {
        assert.deepEqual(byId.get(id), { memory_id: id, confidence: 0.8, confidence_tier: "implied" });
      }
    } finally {
      db.close();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
