/**
 * Key-before-value snippet hygiene (n239).
 *
 * A hint snippet emitted for a keyed source carries its key ahead of the
 * value so no bare value floats without attribution once the line is read
 * outside its `- target:` context:
 *
 * - structured-section facts render `"<section title>: <fact>"` (the key is
 *   the human title, falling back to the normalized section key), and
 * - flat/timeline facts render `"<entity name>: <fact>"` when the fact text
 *   does not already name the entity (name or alias).
 *
 * Values that already open with their key, or already name the entity, are
 * left untouched — keys are never doubled.
 */
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";

import { parseConfig } from "./config.js";
import { buildEntityRecallSection } from "./entity-retrieval.js";
import { clearMemoryCache } from "./memory-cache.js";
import { StorageManager } from "./storage.js";
import type { PluginConfig, TranscriptEntry } from "./types.js";

async function withStorage(run: (storage: StorageManager, memoryDir: string) => Promise<void>) {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-entity-kv-"));
  clearMemoryCache();
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await run(storage, memoryDir);
  } finally {
    clearMemoryCache();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

function recallOptions(storage: StorageManager, memoryDir: string, query: string) {
  const config: PluginConfig = parseConfig({
    openaiApiKey: "sk-test",
    memoryDir,
    workspaceDir: path.join(memoryDir, "workspace"),
  });
  const transcriptEntries: TranscriptEntry[] = [];
  return {
    config,
    storage,
    query,
    recentTurns: 0,
    maxHints: 2,
    maxSupportingFacts: 4,
    maxRelatedEntities: 2,
    maxChars: 10_000,
    transcriptEntries,
  };
}

test("structured-section facts render key-before-value (n239)", async () => {
  await withStorage(async (storage, memoryDir) => {
    await storage.writeEntity("Alice", "person", [], {
      structuredSections: [{ key: "employer", title: "Employer", facts: ["acme corp"] }],
    });
    const section = await buildEntityRecallSection(
      recallOptions(storage, memoryDir, "Tell me about Alice"),
    );
    assert.ok(section, "the section builds");
    assert.match(section, /Employer: acme corp/, "the section title leads the value");
  });
});

test("a section fact that already opens with the key is not double-keyed (n239)", async () => {
  await withStorage(async (storage, memoryDir) => {
    await storage.writeEntity("Alice", "person", [], {
      structuredSections: [{ key: "employer", title: "Employer", facts: ["Employer policies changed in March"] }],
    });
    const section = await buildEntityRecallSection(
      recallOptions(storage, memoryDir, "Tell me about Alice"),
    );
    assert.ok(section, "the section builds");
    assert.match(section, /Employer policies changed in March/);
    assert.doesNotMatch(section, /Employer: Employer/, "the key is never doubled");
  });
});

test("a timeline fact that names no entity gets the entity name as its key (n239)", async () => {
  await withStorage(async (storage, memoryDir) => {
    await storage.writeEntity("Alice", "person", ["keeps the ledger"]);
    const section = await buildEntityRecallSection(
      recallOptions(storage, memoryDir, "Tell me about Alice"),
    );
    assert.ok(section, "the section builds");
    assert.match(section, /Alice: keeps the ledger/, "the entity name leads the bare value");
  });
});

test("a fact that already names the entity stays unprefixed (n239)", async () => {
  await withStorage(async (storage, memoryDir) => {
    await storage.writeEntity("Alice", "person", ["Alice keeps the ledger"]);
    const section = await buildEntityRecallSection(
      recallOptions(storage, memoryDir, "Tell me about Alice"),
    );
    assert.ok(section, "the section builds");
    assert.match(section, /Alice keeps the ledger/);
    assert.doesNotMatch(section, /Alice: Alice/, "the entity key is never doubled");
  });
});

test("a fact naming an alias counts as attributed (n239)", async () => {
  await withStorage(async (storage, memoryDir) => {
    const entityRef = await storage.writeEntity("Alice", "person", ["Al keeps the ledger"]);
    await storage.addEntityAlias(entityRef, "Al");
    const section = await buildEntityRecallSection(
      recallOptions(storage, memoryDir, "Tell me about Alice"),
    );
    assert.ok(section, "the section builds");
    assert.match(section, /Al keeps the ledger/);
    assert.doesNotMatch(section, /Alice: Al/, "an alias mention is attribution enough");
  });
});
