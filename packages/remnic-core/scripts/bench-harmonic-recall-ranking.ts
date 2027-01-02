import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { recordAbstractionNode } from "../src/abstraction-nodes.js";
import { recordCueAnchor } from "../src/cue-anchors.js";
import { searchHarmonicRetrieval } from "../src/harmonic-retrieval.js";

// Pass a baseline harmonic-retrieval.ts from a checkout with dependencies, or
// save `git show <base>:packages/remnic-core/src/harmonic-retrieval.ts` beside the current source.
const baselinePath = process.argv[2];
if (!baselinePath) throw new Error("Usage: tsx bench-harmonic-recall-ranking.ts <baseline-module>");
const baseline: typeof searchHarmonicRetrieval = (await import(pathToFileURL(path.resolve(baselinePath)).href))
  .searchHarmonicRetrieval;
const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-bench-harmonic-ranking-"));
try {
  const recordedAt = "2026-01-01T00:00:00.000Z";
  for (let group = 0; group < 36; group += 1) {
    const nodeRefs = [];
    for (let i = 0; i < 50; i += 1) {
      const nodeId = `topic-${group}-${i}`;
      nodeRefs.push(nodeId);
      await recordAbstractionNode({
        memoryDir,
        node: {
          schemaVersion: 1,
          nodeId,
          recordedAt,
          sessionKey: `session-${i % 5}`,
          kind: "topic",
          abstractionLevel: "meso",
          title: `quartz group${group}`,
          summary: "notes",
        },
      });
    }
    for (let i = 0; i < 12; i += 1) {
      await recordCueAnchor({
        memoryDir,
        anchor: {
          schemaVersion: 1,
          anchorId: `cue-${group}-${i}`,
          anchorType: i % 2 ? "file" : "entity",
          anchorValue: `quartz group${group} variant${i}`,
          normalizedCue: `quartz group${group}`,
          recordedAt,
          sessionKey: "session-0",
          nodeRefs,
        },
      });
    }
  }
  for (const dense of [true, false]) {
    const queries = Array.from({ length: 20 }, (_, i) => ({
      memoryDir,
      query: dense ? "quartz" : `group${i % 9}`,
      sessionKey: `session-${i % 5}`,
      maxResults: 8,
      anchorsEnabled: true,
      useGraphCache: true,
    }));
    for (const options of queries) {
      const expected = await baseline(options);
      assert.equal(expected.length, 8);
      assert.deepEqual(await searchHarmonicRetrieval(options), expected);
    }
    const before: number[] = [];
    const after: number[] = [];
    const samples = { A: before, B: after };
    const arms: ("A" | "B")[] = ["A", "B", "B", "A"];
    for (let round = 0; round < 5; round += 1) {
      for (const arm of arms) {
        const search = arm === "A" ? baseline : searchHarmonicRetrieval;
        const beganAt = performance.now();
        for (const options of queries) await search(options);
        samples[arm].push((performance.now() - beganAt) / queries.length);
      }
    }
    const median = (values: number[]) => {
      values.sort((a, b) => a - b);
      return (values[4] + values[5]) / 2;
    };
    console.log(
      `${dense ? "dense" : "sparse"}: ${median(samples.A).toFixed(3)} -> ${median(samples.B).toFixed(3)} ms/query`
    );
  }
} finally {
  await rm(memoryDir, { recursive: true, force: true });
}
