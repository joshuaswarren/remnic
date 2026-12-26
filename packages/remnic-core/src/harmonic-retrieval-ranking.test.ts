import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { recordAbstractionNode } from "./abstraction-nodes.js";
import { recordCueAnchor } from "./cue-anchors.js";
import { searchHarmonicRetrieval } from "./harmonic-retrieval.js";

test("bounded harmonic recall preserves ranking, ties and matched evidence", async (t) => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-harmonic-ranking-"));
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  const recordedAt = "2026-01-01T00:00:00.000Z";
  for (const nodeId of ["alpha", "beta", "newer", "anchor-only"]) {
    await recordAbstractionNode({
      memoryDir,
      node: {
        schemaVersion: 1,
        nodeId,
        recordedAt: nodeId === "newer" ? "2026-01-01T01:00:00.000Z" : recordedAt,
        sessionKey: nodeId === "beta" ? "preferred" : "other",
        kind: "topic",
        abstractionLevel: "meso",
        title: nodeId === "anchor-only" ? "unrelated" : "quartz",
        summary: "notes",
      },
    });
  }
  const matchedAnchors = [
    { anchorId: "second", anchorType: "entity", anchorValue: "quartz amber" },
    { anchorId: "first", anchorType: "file", anchorValue: "quartz zinc" },
  ] as const;
  for (const anchor of [...matchedAnchors].reverse()) {
    await recordCueAnchor({
      memoryDir,
      anchor: {
        ...anchor,
        schemaVersion: 1,
        normalizedCue: "quartz",
        recordedAt,
        sessionKey: "other",
        nodeRefs: ["alpha", "beta", "newer", "anchor-only"],
      },
    });
  }
  const options = { memoryDir, query: "quartz", anchorsEnabled: true, useGraphCache: true };
  const all = await searchHarmonicRetrieval({ ...options, maxResults: 10 });
  assert.deepEqual(
    all.map(({ node, score }) => [node.nodeId, score]),
    [
      ["newer", 11],
      ["alpha", 11],
      ["beta", 11],
      ["anchor-only", 8],
    ]
  );
  const limited = await searchHarmonicRetrieval({ ...options, maxResults: 2 });
  assert.deepEqual(limited, all.slice(0, 2));
  for (const hit of limited) {
    assert.equal(hit.nodeScore, 3);
    assert.equal(hit.anchorScore, 8);
    assert.deepEqual(hit.matchedFields, ["anchor", "anchorValue", "title"]);
    assert.deepEqual(hit.matchedAnchors, matchedAnchors);
  }
  const boosted = await searchHarmonicRetrieval({ ...options, maxResults: 1, sessionKey: "preferred" });
  assert.deepEqual(boosted, [{ ...all[2], score: 11.5 }]);
  assert.deepEqual(await searchHarmonicRetrieval({ ...options, maxResults: 0 }), []);
});
