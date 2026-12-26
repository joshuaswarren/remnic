import assert from "node:assert/strict";
import test from "node:test";
import { prepareEmbeddingCosine } from "./embedding-cosine.js";

function originalCosine(query: readonly number[], vector: readonly number[]): number {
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

test("cold and warm embedding scans retain exact cosine scores across queries", () => {
  const vectors = Array.from({ length: 64 }, (_, row) =>
    Array.from({ length: 768 }, (_, i) => Math.sin(row * 17 + i * 0.7)),
  );
  const queries = [vectors[7]!, vectors[23]!, Array<number>(768).fill(0)];
  const norms = new WeakMap<readonly number[], number>();
  for (const query of queries) {
    const score = prepareEmbeddingCosine(query, norms);
    const expected = vectors.map((vector) => originalCosine(query, vector));
    assert.deepEqual(vectors.map(score), expected);
    assert.deepEqual(vectors.map(score), expected);
  }
  for (const vector of vectors) assert.ok(norms.has(vector));
});

test("mixed dimensions never reuse or overwrite a full-vector norm for a prefix", () => {
  const norms = new WeakMap<readonly number[], number>();
  const q = [3, 4, 100];
  const long = [4, 3, 100];
  const short = [4, 3];
  const fullScore = prepareEmbeddingCosine(q, norms);
  const shortScore = prepareEmbeddingCosine([3, 4], norms);
  assert.equal(fullScore(long), originalCosine(q, long));
  assert.equal(norms.get(long), Math.sqrt(10025));
  assert.equal(shortScore(long), 24 / 25);
  assert.equal(fullScore(short), 24 / 25);
  assert.equal(norms.has(short), false);
  assert.equal(norms.get(long), Math.sqrt(10025));
  assert.equal(fullScore([]), 0);
  assert.equal(fullScore(long), originalCosine(q, long));
  assert.equal(shortScore(short), 24 / 25);
  assert.equal(norms.get(short), 5);
});

test("replacing an index entry uses the norm of the new vector", () => {
  const norms = new WeakMap<readonly number[], number>();
  const entry = { vector: [3, 4] };
  const score = prepareEmbeddingCosine([1, 0], norms);
  assert.equal(score(entry.vector), 3 / 5);
  entry.vector = [3, 0];
  assert.equal(score(entry.vector), 1);
  assert.equal(norms.get(entry.vector), 3);
});
