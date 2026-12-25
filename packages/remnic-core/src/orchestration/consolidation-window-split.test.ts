import test from "node:test";
import assert from "node:assert/strict";

import { splitConsolidationWindows } from "./consolidation-run.js";
import type { MemoryFile } from "../types.js";

function mem(id: string, created: string): MemoryFile {
  return {
    path: `${id}.md`,
    content: `memory ${id}`,
    frontmatter: {
      id,
      created,
      updated: created,
      category: "fact",
      source: "test",
      confidence: 1,
      confidenceTier: "explicit",
      tags: [],
    },
  };
}

test("splitConsolidationWindows: recent and existing are disjoint", () => {
  const memories = Array.from({ length: 30 }, (_, i) =>
    mem(`m${i}`, `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`),
  );
  const { recent, existing } = splitConsolidationWindows(memories);

  assert.equal(recent.length, 20);
  assert.equal(existing.length, 10);
  const recentIds = new Set(recent.map((m) => m.frontmatter.id));
  for (const m of existing) {
    assert.ok(!recentIds.has(m.frontmatter.id), `${m.frontmatter.id} in both windows`);
  }
  // recent holds the 20 newest; existing is oldest-first and holds the rest.
  assert.equal(recent[0].frontmatter.id, "m29");
  assert.equal(existing[0].frontmatter.id, "m0");
  assert.equal(existing.at(-1)!.frontmatter.id, "m9");
});

test("splitConsolidationWindows: small corpus leaves an empty existing window", () => {
  const { recent, existing } = splitConsolidationWindows(
    [mem("a", "2026-01-01T00:00:00Z"), mem("b", "2026-01-02T00:00:00Z")],
  );
  assert.equal(recent.length, 2);
  assert.deepEqual(existing, []);
});

test("splitConsolidationWindows: ties keep every memory in exactly one window", () => {
  const memories = Array.from({ length: 25 }, (_, i) =>
    mem(`t${i}`, "2026-01-01T00:00:00Z"),
  );
  const { recent, existing } = splitConsolidationWindows(memories);
  assert.equal(recent.length + existing.length, 25);
  const ids = new Set([...recent, ...existing].map((m) => m.frontmatter.id));
  assert.equal(ids.size, 25);
});

test("splitConsolidationWindows: does not mutate the input array", () => {
  const memories = [
    mem("x", "2026-01-02T00:00:00Z"),
    mem("y", "2026-01-01T00:00:00Z"),
  ];
  splitConsolidationWindows(memories);
  assert.equal(memories[0].frontmatter.id, "x");
});
