import assert from "node:assert/strict";
import test from "node:test";

import { orderWindowPaths } from "./windowed-memory-read.js";

/** Small deterministic generator, so a failure names a seed that reproduces it. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Unordered paths, as a disk directory listing returns them. Names mix case, digits and accents. */
function listing(seed: number, size: number): string[] {
  const next = random(seed);
  const names = ["fact", "Fact", "rule", "état", "zeta", "2026", "decision_a", "decision-a"];
  return Array.from({ length: size }, (_, index) => {
    const dir = ["facts", "rules", "corrections", "correctionsOld"][Math.floor(next() * 4)];
    const day = String(1 + Math.floor(next() * 28)).padStart(2, "0");
    return `/store/${dir}/2026-12-${day}/${names[Math.floor(next() * names.length)]}-${Math.floor(next() * 1e6)}-${index}.md`;
  });
}

test("a limited window order starts with exactly the paths of the full order", () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    const paths = listing(seed, 400);
    const input = [...paths];
    const full = orderWindowPaths(paths, "/store/corrections");
    assert.equal(full.length, paths.length);
    for (const limit of [1, 2, 7, 50, 199, 400, 1000]) {
      assert.deepEqual(
        orderWindowPaths(paths, "/store/corrections", limit).slice(0, limit),
        full.slice(0, limit),
        `seed ${seed}, limit ${limit}`,
      );
    }
    assert.deepEqual(paths, input, "the caller's list is not reordered");
  }
});

test("a limited window order does not sort the whole store", (t) => {
  const paths = listing(1, 50_000);
  const compare = String.prototype.localeCompare;
  let comparisons = 0;
  t.mock.method(String.prototype, "localeCompare", function (this: string, other: string) {
    comparisons += 1;
    return compare.call(this, other);
  });
  orderWindowPaths(paths, "/store/corrections", 100);
  const limited = comparisons;
  comparisons = 0;
  orderWindowPaths(paths, "/store/corrections");
  assert.ok(limited * 4 < comparisons, `limited ${limited}, full ${comparisons}`);
});
