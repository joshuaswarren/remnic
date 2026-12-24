import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "../config.js";
import { listPairs } from "./contradiction-review.js";
import { runContradictionScan } from "./contradiction-scan.js";
import { StorageManager } from "../storage.js";
import { makeTempDir } from "../testing/tmp-dir.js";
import type { SemanticDedupLookup } from "../dedup/semantic.js";
import type { MemoryFile } from "../types.js";

function memory(id: string): MemoryFile {
  return {
    path: `/memories/${id}.md`,
    content: `content for ${id}`,
    frontmatter: {
      id,
      category: "fact",
      created: "2026-05-17T00:00:00.000Z",
      updated: "2026-05-17T00:00:00.000Z",
      source: "test",
      confidence: 0.9,
      confidenceTier: "explicit",
      tags: [],
    },
  };
}

/**
 * One scan whose embedding backend reports the given neighbor scores per
 * memory, the way a lookup answers each memory's own query. Memories the
 * map does not name get no neighbors above the floor.
 */
async function scanWithHits(
  hitsByMemory: Record<string, Array<{ id: string; score: number }>>,
): Promise<{ candidates: number; queued: string[] }> {
  const dir = await makeTempDir("contradiction-embedding-floor-");
  const config = parseConfig({
    memoryDir: dir,
    contradictionScan: { enabled: true, similarityFloor: 0.8, maxPairsPerRun: 10 },
  });
  const storage = new StorageManager(dir);
  storage.readAllMemories = async () => [
    memory("anchor"),
    memory("peer-good"),
    memory("peer-nan"),
    memory("peer-inf"),
  ];
  const lookup: SemanticDedupLookup = async (query) => {
    const id = query.startsWith("content for ") ? query.slice("content for ".length) : "";
    return hitsByMemory[id] ?? [];
  };

  const result = await runContradictionScan({
    storage,
    config,
    memoryDir: dir,
    localLlm: null,
    fallbackLlm: null,
    embeddingLookup: lookup,
  });
  const queued = listPairs(dir, { limit: 100 }).pairs.map((pair) => [...pair.memoryIds].sort().join("|")).sort();
  return { candidates: result.candidates, queued };
}

test("an embedding hit whose score is not finite stays below the similarity floor", async () => {
  const { candidates, queued } = await scanWithHits({
    anchor: [
      { id: "peer-good", score: 0.9 },
      { id: "peer-nan", score: Number.NaN },
      { id: "peer-inf", score: Number.POSITIVE_INFINITY },
    ],
  });

  // A NaN or infinite cosine is not a floor pass, so only the reachable pair is queued.
  assert.deepEqual(queued, ["anchor|peer-good"]);
  assert.equal(candidates, 1);
});

test("a floor pass is still queued, and a score below the floor still is not", async () => {
  const { queued } = await scanWithHits({
    anchor: [
      { id: "peer-good", score: 0.85 },
      { id: "peer-nan", score: 0.1 },
    ],
  });

  assert.deepEqual(queued, ["anchor|peer-good"]);
});
