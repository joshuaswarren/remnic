import assert from "node:assert/strict";
import test from "node:test";

import { HnswIndex } from "./hnsw-index.js";

function unit(v: number[]): number[] {
  const norm = Math.hypot(...v);
  return norm === 0 ? v : v.map((x) => x / norm);
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) dot += a[i] * b[i];
  return dot;
}

function exactTopK(
  entries: Record<string, { vector: number[] }>,
  query: number[],
  k: number,
): string[] {
  const q = unit(query);
  return Object.keys(entries)
    .map((id) => ({ id, sim: cosineSimilarity(q, unit(entries[id].vector)) }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, k)
    .map((r) => r.id);
}

/** Deterministic pseudo-random unit vectors in `dim` dimensions. */
function randomEntries(count: number, dim: number, seed: number): Record<string, { vector: number[] }> {
  let state = seed >>> 0;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const entries: Record<string, { vector: number[] }> = {};
  for (let i = 0; i < count; i++) {
    entries[`id${i}`] = { vector: Array.from({ length: dim }, () => next() * 2 - 1) };
  }
  return entries;
}

test("exact-duplicate vectors rank the duplicate first", () => {
  const index = HnswIndex.build(
    {
      a: { vector: [1, 0, 0] },
      b: { vector: [0, 1, 0] },
      c: { vector: [0, 0, 1] },
    },
    { seed: 7 },
  );
  const hits = index.search([1, 0, 0], 1);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, "a");
  assert.ok(Math.abs(hits[0].distance) < 1e-6);
});

test("clustered data: ANN recall matches exact top-k within tolerance", () => {
  const dim = 32;
  const entries = randomEntries(500, dim, 42);
  const index = HnswIndex.build(entries, { seed: 42 });
  assert.equal(index.size, 500);

  // Compare on a set of query directions; ANN must surface the true
  // nearest neighbor nearly every time at ef=64 over only 500 points.
  let recallHits = 0;
  const trials = 25;
  for (let t = 0; t < trials; t++) {
    const q = randomEntries(1, dim, 1000 + t)[`id0`].vector;
    const exact = exactTopK(entries, q, 10);
    const hits = index.search(q, 10, 64);
    assert.equal(hits.length, 10);
    const annSet = new Set(hits.map((h) => h.id));
    // The true top-1 must be present in the ANN set.
    assert.ok(annSet.has(exact[0]), `trial ${t}: top-1 ${exact[0]} missing`);
    // Overlap should be high (>=6 of 10) at this scale.
    const overlap = exact.filter((id) => annSet.has(id)).length;
    if (overlap === 10) recallHits++;
    assert.ok(overlap >= 6, `trial ${t}: only ${overlap}/10 exact hits`);
  }
  assert.ok(recallHits >= trials / 2, `only ${recallHits}/${trials} perfect trials`);
});

test("hits are sorted best-first and carry insertion order", () => {
  const entries = randomEntries(50, 8, 9);
  const index = HnswIndex.build(entries, { seed: 9 });
  const q = unit(randomEntries(1, 8, 77)[`id0`].vector);
  const hits = index.search(q, 10);
  assert.equal(hits.length, 10);
  for (let i = 1; i < hits.length; i++) {
    assert.ok(hits[i].distance >= hits[i - 1].distance - 1e-7);
  }
  // `order` is the position in Object.keys(entries) order.
  const keyOrder = Object.keys(entries);
  for (const hit of hits) {
    assert.equal(keyOrder[hit.order], hit.id);
  }
});

test("k is clamped to the number of indexed nodes", () => {
  const index = HnswIndex.build(
    {
      a: { vector: [1, 0] },
      b: { vector: [0, 1] },
    },
    { seed: 3 },
  );
  const hits = index.search([1, 0], 10);
  assert.equal(hits.length, 2);
});

test("k<=0 and empty index return no hits", () => {
  const empty = new HnswIndex();
  assert.deepEqual(empty.search([1, 0], 5), []);
  const index = HnswIndex.build({ a: { vector: [1, 0] } });
  assert.deepEqual(index.search([1, 0], 0), []);
  assert.deepEqual(index.search([1, 0], -2), []);
});

test("deterministic builds: same entries + seed give identical hit lists", () => {
  const entries = randomEntries(120, 16, 5);
  const a = HnswIndex.build(entries, { seed: 11 });
  const b = HnswIndex.build(entries, { seed: 11 });
  const q = randomEntries(1, 16, 99)[`id0`].vector;
  assert.deepEqual(a.search(q, 8), b.search(q, 8));
});

test("zero-norm vectors are handled without NaN", () => {
  const index = HnswIndex.build(
    {
      zero: { vector: [0, 0, 0] },
      x: { vector: [1, 0, 0] },
    },
    { seed: 1 },
  );
  const hits = index.search([0, 0, 0], 2);
  assert.equal(hits.length, 2);
  for (const hit of hits) {
    assert.ok(Number.isFinite(hit.distance));
  }
});

test("incremental add() keeps the index searchable", () => {
  const index = new HnswIndex({ seed: 4 });
  const entries = randomEntries(80, 12, 21);
  for (const id of Object.keys(entries)) index.add(id, entries[id].vector);
  assert.equal(index.size, 80);
  const q = entries["id30"].vector;
  const hits = index.search(q, 1, 32);
  assert.equal(hits[0].id, "id30");
});
