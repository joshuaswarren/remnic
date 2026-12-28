import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "../config.js";
import { Orchestrator } from "../orchestrator.js";
import { memoryForResult } from "../recall-memory-map.js";
import { StorageManager } from "../storage.js";
import type { MemoryFile } from "../types.js";
import { recentScanCandidates } from "./recall-recent-scan.js";

function memory(id: string, updated: string): MemoryFile {
  return {
    path: `/store/${id}.md`,
    content: `content of ${id}`,
    frontmatter: {
      id,
      category: "fact",
      created: updated,
      updated,
      source: "test",
      confidence: 0.9,
      confidenceTier: "explicit",
      tags: [],
    },
  };
}

test("recentScanCandidates orders newest first and keys memories the way ranking looks them up", () => {
  const memories = [
    memory("old", "2026-01-01T00:00:00.000Z"),
    memory("new", "2026-03-01T00:00:00.000Z"),
    memory("tie-a", "2026-02-01T00:00:00.000Z"),
    memory("tie-b", "2026-02-01T00:00:00.000Z"),
  ];
  const { results, memoryByPath } = recentScanCandidates(memories, () => "team");

  assert.deepEqual(results.map((result) => result.docid), ["new", "tie-a", "tie-b", "old"]);
  assert.deepEqual(results.map((result) => result.score), [1, 0.75, 0.5, 0.25]);
  for (const result of results) {
    assert.equal(memoryForResult(memoryByPath, result)?.frontmatter.id, result.docid);
  }
  assert.deepEqual(recentScanCandidates([], () => "team"), { results: [], memoryByPath: new Map() });
});

test("a recall without a search index ranks the memories it loaded instead of reading them again", async (t) => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-recent-scan-"));
  const orchestrator = new Orchestrator(
    parseConfig({
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      openaiApiKey: "sk-test",
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      initGateTimeoutMs: 200,
    }),
  );
  try {
    await orchestrator.storage.ensureDirectories();
    const written = new Set<string>();
    for (const city of ["Oslo", "Lima", "Kyoto", "Accra", "Quito", "Turin"]) {
      const { id } = await orchestrator.storage.writeMemory("fact", `The ${city} office handles billing exports.`, {
        source: "test",
      });
      written.add(id);
    }

    const readAgain: string[] = [];
    const read = StorageManager.prototype.readMemoryByPath;
    t.mock.method(
      StorageManager.prototype,
      "readMemoryByPath",
      async function (this: StorageManager, filePath: string) {
        if (written.has(path.basename(filePath, ".md"))) readAgain.push(filePath);
        return read.call(this, filePath);
      },
    );
    const context = await orchestrator.recall("Which office handles billing exports?", "recent-scan-session");

    assert.match(context, /office handles billing exports/);
    assert.deepEqual(readAgain, [], "ranking must use the memories the scan already loaded");
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
