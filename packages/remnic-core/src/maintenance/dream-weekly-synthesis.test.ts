import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  detectCrossDomainMissingLinks,
  fingerprintUndirectedEdges,
  memoryPathDomain,
  runWeeklyDreamMissingLinkSynthesis,
  weeklyDreamSynthesisReportPath,
} from "./dream-weekly-synthesis.js";

test("memoryPathDomain reads namespace slug when present", () => {
  assert.equal(memoryPathDomain("namespaces/research/facts/a.md"), "research");
  assert.equal(memoryPathDomain("facts/b.md"), "facts");
});

test("detectCrossDomainMissingLinks reports cross-domain pairs with two shared neighbors", () => {
  const nodes = [
    { id: "namespaces/a/x.md", domain: "a" },
    { id: "namespaces/b/y.md", domain: "b" },
    { id: "hub-1.md", domain: "shared" },
    { id: "hub-2.md", domain: "shared" },
  ];
  const edges = [
    { a: "namespaces/a/x.md", b: "hub-1.md" },
    { a: "namespaces/a/x.md", b: "hub-2.md" },
    { a: "namespaces/b/y.md", b: "hub-1.md" },
    { a: "namespaces/b/y.md", b: "hub-2.md" },
  ];
  const links = detectCrossDomainMissingLinks(nodes, edges, 2);
  assert.equal(links.length, 1);
  assert.deepEqual(links[0]!.sharedNeighbors.sort(), ["hub-1.md", "hub-2.md"]);
});

test("detectCrossDomainMissingLinks ignores pairs with a direct edge", () => {
  const nodes = [
    { id: "n1", domain: "one" },
    { id: "n2", domain: "two" },
    { id: "hub-1", domain: "h" },
    { id: "hub-2", domain: "h" },
  ];
  const edges = [
    { a: "n1", b: "hub-1" },
    { a: "n1", b: "hub-2" },
    { a: "n2", b: "hub-1" },
    { a: "n2", b: "hub-2" },
    { a: "n1", b: "n2" },
  ];
  assert.equal(detectCrossDomainMissingLinks(nodes, edges, 2).length, 0);
});

test("detectCrossDomainMissingLinks uses hub adjacency on a sparse bipartite graph", () => {
  const nodes = [
    { id: "namespaces/a/leaf-0.md", domain: "a" },
    { id: "namespaces/b/leaf-0.md", domain: "b" },
    { id: "hub-left.md", domain: "h" },
    { id: "hub-right.md", domain: "h" },
  ];
  const edges = [
    { a: "namespaces/a/leaf-0.md", b: "hub-left.md" },
    { a: "namespaces/a/leaf-0.md", b: "hub-right.md" },
    { a: "namespaces/b/leaf-0.md", b: "hub-left.md" },
    { a: "namespaces/b/leaf-0.md", b: "hub-right.md" },
  ];
  assert.equal(detectCrossDomainMissingLinks(nodes, edges, 2).length, 1);
});

test("detectCrossDomainMissingLinks stays fast on a sparse hub graph", () => {
  const nodes = [
    { id: "hub-1.md", domain: "h" },
    { id: "hub-2.md", domain: "h" },
  ];
  const edges: { a: string; b: string }[] = [];
  for (let i = 0; i < 120; i += 1) {
    const idA = `namespaces/a/n${i}.md`;
    const idB = `namespaces/b/n${i}.md`;
    nodes.push({ id: idA, domain: "a" }, { id: idB, domain: "b" });
    edges.push(
      { a: idA, b: "hub-1.md" },
      { a: idB, b: "hub-1.md" },
      { a: idA, b: "hub-2.md" },
      { a: idB, b: "hub-2.md" },
    );
  }
  const t0 = performance.now();
  const links = detectCrossDomainMissingLinks(nodes, edges, 2, { maxOutputLinks: 10 });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 1_500, `hub-centric pass should stay sparse (${elapsedMs.toFixed(0)}ms)`);
  assert.ok(links.length > 0 && links.length <= 10);
  assert.equal(links[0]!.sharedNeighbors.length, 2);
});

test("fingerprintUndirectedEdges is order-independent", () => {
  const edges = [
    { a: "namespaces/a/x.md", b: "hub.md" },
    { a: "hub.md", b: "namespaces/b/y.md" },
  ];
  assert.equal(fingerprintUndirectedEdges(edges), fingerprintUndirectedEdges([...edges].reverse()));
});

test("runWeeklyDreamMissingLinkSynthesis is idempotent for the same week and graph", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "dream-weekly-idem-"));
  try {
    const graphsDir = path.join(memoryDir, "state", "graphs");
    await mkdir(graphsDir, { recursive: true });
    const edgeLine = JSON.stringify({
      from: "namespaces/a/x.md",
      to: "hub-1.md",
      type: "entity",
      weight: 1,
      label: "e",
      ts: "2026-12-20T00:00:00.000Z",
    });
    await writeFile(path.join(graphsDir, "entity.jsonl"), `${edgeLine}\n`, "utf8");

    const weekId = "2026-W51";
    const graphCaps = { entityGraph: true, timeGraph: false, causalGraph: false };
    const first = await runWeeklyDreamMissingLinkSynthesis(memoryDir, { weekId, graphCaps });
    const reportPath = weeklyDreamSynthesisReportPath(memoryDir, weekId);
    assert.ok(reportPath);
    const rawFirst = await readFile(reportPath!, "utf8");
    const second = await runWeeklyDreamMissingLinkSynthesis(memoryDir, { weekId, graphCaps });
    const rawSecond = await readFile(reportPath!, "utf8");
    assert.equal(rawSecond, rawFirst, "repeat run in the same week must not rewrite artifact");
    assert.deepEqual(second.missingLinks, first.missingLinks);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});