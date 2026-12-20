import assert from "node:assert/strict";
import test from "node:test";

import {
  detectCrossDomainMissingLinks,
  memoryPathDomain,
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