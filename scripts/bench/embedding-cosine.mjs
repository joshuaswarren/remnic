// Run with: node --experimental-strip-types scripts/bench/embedding-cosine.mjs
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { prepareEmbeddingCosine } from "../../packages/remnic-core/src/embedding-cosine.ts";

function originalCosine(query, vector) {
  const length = Math.min(query.length, vector.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < length; i++) {
    const a = query[i] ?? 0;
    const b = vector[i] ?? 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  return denominator === 0 ? 0 : dot / denominator;
}

let state = 1759;
function nextComponent() {
  state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
  return state / 0x8000_0000 - 1;
}

for (const [entries, dimensions] of [[2_000, 384], [6_000, 1_536]]) {
  const vectors = Array.from({ length: entries }, () => Array.from({ length: dimensions }, nextComponent));
  const queries = Array.from({ length: 5 }, () => Array.from({ length: dimensions }, nextComponent));
  const indexNorms = new WeakMap();
  const baseline = (query) => (vector) => originalCosine(query, vector);
  const cold = (query) => prepareEmbeddingCosine(query, new WeakMap());
  const warm = (query) => prepareEmbeddingCosine(query, indexNorms);
  const expected = queries.map((query) => {
    const scores = vectors.map(baseline(query));
    assert.deepEqual(vectors.map(cold(query)), scores);
    assert.deepEqual(vectors.map(warm(query)), scores);
    return scores.reduce((sum, score) => sum + score, 0);
  });

  function timeScan(prepare) {
    const start = performance.now();
    let checksum = 0;
    for (const query of queries) {
      const score = prepare(query);
      let sum = 0;
      for (const vector of vectors) sum += score(vector);
      checksum += sum;
    }
    const elapsed = performance.now() - start;
    assert.equal(checksum, expected.reduce((sum, score) => sum + score, 0));
    return elapsed / queries.length;
  }

  const kernels = [baseline, cold, warm];
  const samples = kernels.map(() => []);
  for (const kernel of kernels) timeScan(kernel);
  for (let sample = 0; sample < 9; sample++) {
    for (let step = 0; step < kernels.length; step++) {
      const index = (sample + step) % kernels.length;
      samples[index].push(timeScan(kernels[index]));
    }
  }
  const [before, first, cached] = samples.map((series) => series.sort((a, b) => a - b)[4]);
  console.log(`| ${entries} | ${dimensions} | ${before.toFixed(3)} | ${first.toFixed(3)} | ${cached.toFixed(3)} | ${(before / cached).toFixed(2)}x |`);
}
