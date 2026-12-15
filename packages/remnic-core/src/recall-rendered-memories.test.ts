import assert from "node:assert/strict";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { EngramAccessService } from "./access-service.js";
import { parseConfig } from "./config.js";
import { Orchestrator } from "./orchestrator.js";
import {
  filterRenderedRecallMemories,
  recallMemoryKey,
  type RenderedRecallMemories,
} from "./recall-rendered-memories.js";

const QUERY = "solar observatory equipment";

test("recall retains citations only for hydrated, tag-matching memory rows", async (t) => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-citation-parity-"));
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir,
    workspaceDir: memoryDir,
    qmdEnabled: false,
    embeddingFallbackEnabled: false,
    recallPlannerEnabled: false,
    sharedContextEnabled: false,
    injectQuestions: true,
    recallBudgetChars: 1600,
  }));
  t.after(async () => {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  });
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  const retained = await orchestrator.storage.writeMemory("fact", "The solar observatory uses a brass telescope.", {
    tags: ["equipment"],
  });
  const excluded = await orchestrator.storage.writeMemory("fact", "The solar observatory has a cobalt awning.", {
    tags: ["building"],
  });
  await orchestrator.storage.writeQuestion("Who maintains the heliostat?", "Equipment log.", 1);
  const service = new EngramAccessService(orchestrator);

  const full = await service.recall({ query: QUERY, sessionKey: "full", mode: "full" });
  assert.equal(full.results.length, 2);
  assert.match(full.context, /\[\d+\].*score: .*\n[^\n]*brass telescope/);
  const filtered = await service.recall({
    query: QUERY, sessionKey: "filtered", mode: "full", tags: ["equipment"],
  });
  assert.deepEqual(filtered.results.map(({ id }) => id), [retained.id]);
  assert.match(filtered.context, /\[\d+\].*score: .*\n[^\n]*brass telescope/);
  assert.doesNotMatch(filtered.context, /cobalt awning/);
  assert.ok(filtered.context.length <= full.context.length);
  assert.equal(filtered.contextComposition?.footer, full.contextComposition?.footer);

  // Simulate a row disappearing after retrieval and budget admission but
  // before the access surface reads its structured result.
  const recall = orchestrator.recall.bind(orchestrator);
  t.mock.method(orchestrator, "recall", async (...args: Parameters<typeof recall>) => {
    const context = await recall(...args);
    await unlink(excluded.memory.path);
    return context;
  });
  const afterRemoval = await service.recall({ query: QUERY, sessionKey: "removed", mode: "full" });
  assert.deepEqual(afterRemoval.results.map(({ id }) => id), [retained.id]);
  assert.match(afterRemoval.context, /\[\d+\].*score: .*\n[^\n]*brass telescope/);
  assert.doesNotMatch(afterRemoval.context, /cobalt awning/);
  assert.equal(afterRemoval.contextComposition?.footer, full.contextComposition?.footer);
});

test("a truncated last section's trailing whitespace still reconciles rendered rows", () => {
  const keptRow = "## Memories\n\n[1] brass telescope";
  const droppedRow = "[2] cobalt awning";
  const section = `${keptRow}\n\n${droppedRow}\n\n...(trimmed)\n`;
  const rendered: RenderedRecallMemories = {
    sections: [section],
    sectionIndex: 0,
    rows: [
      { reference: { id: "m-kept", path: "kept.md" }, start: 0, end: keptRow.length },
      {
        reference: { id: "m-dropped", path: "dropped.md" },
        start: keptRow.length + 2,
        end: keptRow.length + 2 + droppedRow.length,
      },
    ],
  };
  // The composition context is trim()-bounded, so it ends "...(trimmed)"
  // while the assembled join ends "...(trimmed)\n".
  const composition = { context: section.trim() };
  const admitted = new Set([recallMemoryKey({ id: "m-kept", path: "kept.md" })]);
  const filtered = filterRenderedRecallMemories(composition, rendered, admitted, false);
  assert.ok(filtered.context.includes("brass telescope"));
  assert.ok(!filtered.context.includes("cobalt awning"));
  assert.ok(filtered.context.includes("...(trimmed)"));
});
