import assert from "node:assert/strict";
import test from "node:test";

import { buildJaccardCandidateIndex } from "./jaccard-candidate-index.js";

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function jaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  const union = left.size + right.size - shared;
  return union === 0 ? 0 : shared / union;
}

function randomSets(random: () => number, count: number, vocabulary: number): Array<Set<string> | null> {
  const sets: Array<Set<string> | null> = [];
  for (let index = 0; index < count; index += 1) {
    if (random() < 0.05) {
      sets.push(random() < 0.5 ? null : new Set());
      continue;
    }
    // A copy of an earlier set with a token or two changed, so pairs at and near the floor exist.
    const earlier = index > 0 && random() < 0.4 ? sets[Math.floor(random() * index)] : null;
    const tokens = new Set(earlier ?? []);
    const edits = earlier ? Math.floor(random() * 3) : 1 + Math.floor(random() * 7);
    for (let edit = 0; edit < edits; edit += 1) {
      const token = `t${Math.floor(random() ** 2 * vocabulary)}`;
      if (earlier && random() < 0.5 && tokens.size > 1) tokens.delete([...tokens][0]);
      else tokens.add(token);
    }
    sets.push(tokens);
  }
  return sets;
}

test("every pair at or above the floor is listed, in both directions and in ascending order", () => {
  const random = seededRandom(20261223);
  for (const minJaccard of [0.1, 0.4, 0.5, 0.66, 0.9, 1]) {
    const sets = randomSets(random, 160, 40);
    const index = buildJaccardCandidateIndex(sets, minJaccard);
    let reaching = 0;
    for (let low = 0; low < sets.length; low += 1) {
      const after = index.after(low);
      const before = index.before(low);
      assert.deepEqual(after, [...new Set(after)].sort((a, b) => a - b));
      assert.deepEqual(before, [...new Set(before)].sort((a, b) => a - b));
      assert.ok(after.every((peer) => peer > low));
      assert.ok(before.every((peer) => peer < low));
      for (let high = low + 1; high < sets.length; high += 1) {
        const lowSet = sets[low];
        const highSet = sets[high];
        if (!lowSet || !highSet || jaccard(lowSet, highSet) < minJaccard) continue;
        reaching += 1;
        assert.ok(after.includes(high), `floor ${minJaccard}: ${high} missing after ${low}`);
        assert.ok(index.before(high).includes(low), `floor ${minJaccard}: ${low} missing before ${high}`);
      }
    }
    assert.ok(reaching > 0, `floor ${minJaccard}: the corpus must hold pairs that reach it`);
  }
});

test("a pair exactly at the floor is listed", () => {
  // 33 shared of 50 distinct tokens is 0.66; 2 shared of 5 is 0.4.
  const shared = Array.from({ length: 33 }, (_, n) => `shared${n}`);
  const wide = [
    new Set([...shared, ...Array.from({ length: 9 }, (_, n) => `left${n}`)]),
    new Set([...shared, ...Array.from({ length: 8 }, (_, n) => `right${n}`)]),
  ];
  assert.equal(jaccard(wide[0], wide[1]), 0.66);
  assert.deepEqual(buildJaccardCandidateIndex(wide, 0.66).after(0), [1]);

  const narrow = [new Set(["a", "b", "c"]), new Set(["b", "c", "d", "e"])];
  assert.equal(jaccard(narrow[0], narrow[1]), 0.4);
  assert.deepEqual(buildJaccardCandidateIndex(narrow, 0.4).before(1), [0]);
});

test("a token every set carries does not make every set a candidate for every other", () => {
  const sets = Array.from(
    { length: 300 },
    (_, index) => new Set(["everywhere", ...Array.from({ length: 9 }, (_, n) => `only-${index}-${n}`)]),
  );
  const index = buildJaccardCandidateIndex(sets, 0.66);
  for (let at = 0; at < sets.length; at += 1) {
    assert.deepEqual(index.after(at), []);
    assert.deepEqual(index.before(at), []);
  }
});

test("sets are only paired inside their partition", () => {
  const sets = [new Set(["a", "b"]), new Set(["a", "b"]), new Set(["a", "b"]), new Set(["a", "b"])];
  const partitions = ["fact", "preference", "fact", undefined];
  const index = buildJaccardCandidateIndex(sets, 0.5, { partitionOf: (at) => partitions[at] });
  assert.deepEqual(index.after(0), [2]);
  assert.deepEqual(index.before(2), [0]);
  assert.deepEqual(index.after(1), []);
  assert.deepEqual(index.before(3), []);
});

test("a floor that cannot prune is refused", () => {
  for (const minJaccard of [0, -0.1, Number.NaN]) {
    assert.throws(() => buildJaccardCandidateIndex([new Set(["a"])], minJaccard), RangeError);
  }
});

test("a floor above 1 lists no pair, since none can reach it", () => {
  const index = buildJaccardCandidateIndex([new Set(["a", "b"]), new Set(["a", "b"])], 1.5);
  assert.deepEqual(index.after(0), []);
  assert.deepEqual(index.before(1), []);
});
