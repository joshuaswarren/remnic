import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "../config.js";
import { StorageManager } from "../storage.js";
import { makeTempDir } from "../testing/tmp-dir.js";
import type { MemoryFile } from "../types.js";
import { listPairs, writePairs, type ContradictionPair } from "./contradiction-review.js";
import { runContradictionScan } from "./contradiction-scan.js";

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function memory(id: string, tags: string[], entityRef?: string): MemoryFile {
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
      tags,
      entityRef,
    },
  };
}

function randomCorpus(seed: number, count: number): MemoryFile[] {
  const random = seededRandom(seed);
  const corpus: MemoryFile[] = [];
  for (let index = 0; index < count; index += 1) {
    const tags = new Set<string>();
    const tagCount = Math.floor(random() * 5);
    while (tags.size < tagCount) {
      const tag = `topic${Math.floor(random() ** 2 * 30)}`;
      tags.add(random() < 0.3 ? tag.toUpperCase() : tag);
    }
    corpus.push(
      memory(
        `m-${String(Math.floor(random() * 1e6)).padStart(6, "0")}-${index}`,
        [...tags],
        random() < 0.2 ? `entity-${Math.floor(random() * 5)}` : undefined,
      ),
    );
  }
  return corpus;
}

/** Every pair, in id order, the way the scan walked them before it indexed tags. */
function everyPairReference(corpus: MemoryFile[], floor: number, maxPairs: number): string[] {
  const ordered = [...corpus].sort((a, b) => a.frontmatter.id.localeCompare(b.frontmatter.id));
  const lowered = ordered.map((entry) => new Set(entry.frontmatter.tags.map((tag) => tag.toLowerCase())));
  const expected: string[] = [];
  // Memories of one entity are paired first, whatever their tags. The groups
  // are trimmed refs, exactly what shareEntityRef() compares.
  const entities = [...new Set(ordered.flatMap((entry) => entry.frontmatter.entityRef?.trim() ?? []))].sort();
  for (const entity of entities) {
    const group = ordered.filter((entry) => entry.frontmatter.entityRef?.trim() === entity);
    for (let low = 0; low < group.length; low += 1) {
      for (let high = low + 1; high < group.length; high += 1) {
        if (expected.length < maxPairs) expected.push(`${group[low].frontmatter.id}|${group[high].frontmatter.id}`);
      }
    }
  }
  for (let low = 0; low < ordered.length; low += 1) {
    for (let high = low + 1; high < ordered.length; high += 1) {
      const refLow = ordered[low].frontmatter.entityRef;
      if (refLow && refLow === ordered[high].frontmatter.entityRef) continue;
      const shared = [...lowered[low]].filter((tag) => lowered[high].has(tag)).length;
      const union = lowered[low].size + lowered[high].size - shared;
      if ((union === 0 ? 0 : shared / union) < floor) continue;
      if (expected.length < maxPairs) expected.push(`${ordered[low].frontmatter.id}|${ordered[high].frontmatter.id}`);
    }
  }
  return expected.sort();
}

async function scanPairs(corpus: MemoryFile[], floor: number, maxPairs: number): Promise<string[]> {
  const dir = await makeTempDir("contradiction-topic-pairs-");
  const config = parseConfig({
    memoryDir: dir,
    contradictionScan: { enabled: true, topicOverlapFloor: floor, maxPairsPerRun: maxPairs },
  });
  // The scan reads the corpus through this one method; no LLM means every candidate is queued for a person.
  const storage = new StorageManager(dir);
  storage.readAllMemories = async () => corpus;
  const result = await runContradictionScan({ storage, config, memoryDir: dir, localLlm: null, fallbackLlm: null });
  const queued = listPairs(dir, { limit: 1_000_000 }).pairs.map((pair) => [...pair.memoryIds].sort().join("|")).sort();
  assert.equal(result.queued, queued.length);
  return queued;
}

test("the tag-indexed scan queues the pairs the every-pair scan queued, under the same cap", async () => {
  const corpus = randomCorpus(41, 220);
  for (const floor of [0.25, 0.4, 0.75, 1]) {
    const everyPair = everyPairReference(corpus, floor, Number.MAX_SAFE_INTEGER);
    assert.ok(everyPair.length > 20, `floor ${floor}: the corpus must hold tag pairs`);
    assert.deepEqual(await scanPairs(corpus, floor, 100_000), everyPair, `floor ${floor}, uncapped`);
    const cap = Math.floor(everyPair.length / 2);
    assert.deepEqual(await scanPairs(corpus, floor, cap), everyPairReference(corpus, floor, cap), `floor ${floor}, capped`);
  }
});

test("a zero tag floor still pairs memories that share no tag", async () => {
  const corpus = [memory("a", ["alpha"]), memory("b", []), memory("c", ["gamma"])];
  assert.deepEqual(await scanPairs(corpus, 0, 10), ["a|b", "a|c", "b|c"]);
});

test("a padded entityRef pairs with the same ref written clean", async () => {
  // Strategy 1 groups trimmed refs; shareEntityRef() compares trimmed refs.
  // Before the groups were keyed on the raw string, so these two fell between
  // the strategies: no shared entity group, and strategy 2 skipped them as
  // same-entity. The pair was never scanned.
  const corpus = [
    memory("a", [], "Alice"),
    memory("b", [], "Alice  "),
    memory("c", [], "Bob"),
  ];
  assert.deepEqual(await scanPairs(corpus, 0.5, 10), ["a|b"]);
});

test("a whitespace-only entityRef is no ref", async () => {
  // shareEntityRef() treats a ref that trims to empty as absent, so the scan
  // must not group by it: the pair can only come from shared tags.
  const corpus = [memory("a", ["only"], "   "), memory("b", ["only"], "\t")];
  assert.deepEqual(await scanPairs(corpus, 1, 10), ["a|b"]);
  // with no tags and no entity group the pair is only reachable at a zero floor,
  // where every pair passes anyway
  assert.deepEqual(await scanPairs([memory("a", [], "  "), memory("b", [], "\t\n")], 1, 10), []);
});

function unscopedPair(index: number): Omit<ContradictionPair, "pairId"> & { memoryIds: [string, string] } {
  return {
    memoryIds: [`left-${index}`, `right-${index}`],
    verdict: "contradicts",
    rationale: "test",
    confidence: 0.9,
    detectedAt: "2026-05-17T00:00:00.000Z",
  };
}

test("writing a batch of pairs lists the queue directory twice, not once per pair", async (t) => {
  const dir = await makeTempDir("contradiction-batch-write-");
  const queueDir = path.join(dir, ".review", "contradictions");
  fs.mkdirSync(queueDir, { recursive: true });
  const staleMarker = path.join(queueDir, ".unscoped-migrated-0000000000000000.done");
  const peerMarker = path.join(queueDir, ".unscoped-migrated-1111111111111111.done");
  fs.writeFileSync(staleMarker, "");

  const listings = t.mock.method(fs, "readdirSync");
  // A peer finishes a migration, and writes its marker, while the batch is half written.
  const realRename = fs.renameSync;
  let renames = 0;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    realRename(from, to);
    renames += 1;
    if (renames === 3) fs.writeFileSync(peerMarker, "");
  });

  const written = writePairs(dir, Array.from({ length: 8 }, (_, index) => unscopedPair(index)));

  assert.equal(written.length, 8);
  assert.equal(listings.mock.callCount(), 2);
  assert.equal(fs.existsSync(staleMarker), false);
  assert.equal(fs.existsSync(peerMarker), false, "a marker written mid-batch must not outlive the batch");
  assert.equal(listPairs(dir, { limit: 100 }).total, 8);
});
