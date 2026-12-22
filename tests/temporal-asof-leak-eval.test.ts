/**
 * Strict `asOf` leak evaluation: a pinned recall may only show what was
 * authoritative at the pin. Every future value carries a unique marker, so a
 * leak through ANY recall section fails the test, not only through result paths.
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "@remnic/core/config";
import { Orchestrator } from "@remnic/core/orchestrator";

/** One fact replaced twice; each epoch ends exactly where the next begins. */
const TIMELINE = [
  { from: "2026-01-01T00:00:00.000Z", until: "2026-03-01T00:00:00.000Z", marker: "austinsite" },
  { from: "2026-03-01T00:00:00.000Z", until: "2026-06-01T00:00:00.000Z", marker: "berlinsite" },
  { from: "2026-06-01T00:00:00.000Z", until: undefined, marker: "cairosite" },
] as const;

const QUERIES = [
  { asOf: "2025-12-31T23:59:59.999Z", expected: undefined },
  { asOf: "2026-01-01T00:00:00.000Z", expected: "austinsite" },
  { asOf: "2026-02-28T23:59:59.999Z", expected: "austinsite" },
  // The interval is half-open: at the boundary the successor is the truth.
  { asOf: "2026-03-01T00:00:00.000Z", expected: "berlinsite" },
  // Same instant as 2026-05-31T23:30Z; a string comparison would pick Cairo.
  { asOf: "2026-06-01T01:30:00.000+02:00", expected: "berlinsite" },
  { asOf: "2026-06-01T00:00:00.000Z", expected: "cairosite" },
] as const;

/** Written today, with no validity interval, so no historical pin may show them. */
const UNDATED = ["entityfuture", "profilefuture", "questionfuture", "artifactfuture"] as const;

const QUERY = "Where is Project Orion based?";

async function seed() {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-asof-leak-"));
  const orchestrator = new Orchestrator(
    parseConfig({
      openaiApiKey: "sk-test",
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      chunkingEnabled: false,
      // Nothing calls initialize(), so every recall would sit out the default 30 s gate.
      initGateTimeoutMs: 1_000,
      temporalSupersessionEnabled: true,
      temporalSupersessionIncludeInRecall: false,
      verbatimArtifactsEnabled: true,
      entityRetrievalEnabled: true,
      injectQuestions: true,
    }),
  );
  const { storage } = orchestrator;
  for (const epoch of TIMELINE) {
    const { id } = await storage.writeMemory("fact", `Project Orion is based at ${epoch.marker}.`, {
      tags: ["orion", "location"],
    });
    const memory = (await storage.readAllMemories()).find((m) => m.frontmatter.id === id);
    assert.ok(memory);
    await storage.writeMemoryFrontmatter(memory, { valid_at: epoch.from });
    if (epoch.until) {
      await storage.writeMemoryFrontmatter(memory, {
        valid_at: epoch.from,
        status: "superseded",
        supersededAt: epoch.until,
        invalid_at: epoch.until,
      });
    }
  }
  await storage.writeEntity("Project Orion", "project", ["Project Orion is based at entityfuture."]);
  await storage.writeProfile("# Profile\n\n- Works on Project Orion at profilefuture.");
  await storage.writeQuestion("Will Project Orion move to questionfuture?", "Project Orion", 1);
  await storage.writeArtifact("Project Orion is based at artifactfuture.", { tags: ["orion"] });
  return orchestrator;
}

test("asOf eval: each pin returns its own epoch and nothing from any other", async () => {
  const orchestrator = await seed();
  for (const mode of ["full", "interactive"] as const) {
    for (const { asOf, expected } of QUERIES) {
      const context = await orchestrator.recall(QUERY, `asof-${mode}-${asOf}`, {
        asOf,
        ...(mode === "interactive" ? { interactiveRecall: true } : { mode }),
      });
      for (const { marker } of TIMELINE) {
        assert.equal(context.includes(marker), marker === expected, `${mode} asOf=${asOf} ${marker}\n${context}`);
      }
      for (const marker of UNDATED) {
        assert.ok(!context.includes(marker), `${mode} asOf=${asOf} leaked ${marker}\n${context}`);
      }
    }
  }
});

test("asOf eval control: unpinned recall does show the undated surfaces", async () => {
  const orchestrator = await seed();
  const context = await orchestrator.recall(QUERY, "asof-control", { mode: "full" });
  assert.ok(context.includes("cairosite"), context);
  for (const marker of UNDATED) assert.ok(context.includes(marker), `${marker} missing\n${context}`);
});
