import assert from "node:assert/strict";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import test from "node:test";

import type { EntityFile } from "../types.js";
import { listStaleEntitySynthesisNames } from "./entity-synthesis-queue.js";

function entity(name: string, timestamps: string[], synthesis?: string): EntityFile {
  return {
    name,
    type: "project",
    updated: "2026-05-17T00:00:00.000Z",
    facts: [],
    synthesis,
    synthesisUpdatedAt: synthesis ? "2026-12-31T00:00:00.000Z" : undefined,
    synthesisTimelineCount: synthesis ? timestamps.length : undefined,
    timeline: timestamps.map((timestamp, index) => ({ timestamp, text: `${name} fact ${index}` })),
    relationships: [],
    activity: [],
    aliases: [],
  };
}

test("stale entities are listed newest evidence first; fresh, empty and missing ones are left out", async () => {
  const entities = new Map<string, EntityFile | null>([
    ["older", entity("older", ["2026-01-05T00:00:00.000Z", "2026-01-02T00:00:00.000Z"])],
    ["fresh", entity("fresh", ["2026-03-01T00:00:00.000Z"], "Already synthesized.")],
    ["newest", entity("newest", ["2026-02-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z"])],
    ["missing", null],
    ["no-evidence", entity("no-evidence", [])],
    ["tie-first", entity("tie-first", ["2026-04-01T00:00:00.000Z"])],
    ["tie-second", entity("tie-second", ["2026-04-01T00:00:00.000Z"])],
  ]);

  const names = await listStaleEntitySynthesisNames([...entities.keys()], async (name) => entities.get(name) ?? null);

  assert.deepEqual(names, ["newest", "tie-first", "tie-second", "older"]);
});

test("entity files are read a bounded batch at a time", async () => {
  const names = Array.from({ length: 450 }, (_, index) => `entity-${index}`);
  let open = 0;
  let widest = 0;

  const stale = await listStaleEntitySynthesisNames(names, async (name) => {
    open += 1;
    widest = Math.max(widest, open);
    await nextMacrotask();
    open -= 1;
    return entity(name, ["2026-04-01T00:00:00.000Z"]);
  });

  assert.equal(stale.length, 450);
  assert.equal(widest, 200);
});
