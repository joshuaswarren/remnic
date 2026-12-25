import assert from "node:assert/strict";
import nodeTest from "node:test";

import {
  fitEmbeddingRotation,
  rotationOrthogonalityError,
  translateEmbedding,
  verifyCosinePreservation,
  verifyCrossEmbedderAlignment,
} from "./embedding-procrustes.js";
import {
  createHysteresisState,
  observeHysteresis,
  type HysteresisObservation,
} from "./observation-hysteresis.js";

// The repository runs node:test; Vitest --globals runs these same assertions locally.
const globals: object = globalThis;
const test = "test" in globals && globals.test instanceof Function ? globals.test : nodeTest;

function anchors(count: number, dimension = 4): number[][] {
  return Array.from({ length: count }, (_, i) => Array.from({ length: dimension }, (_, j) =>
    Math.sin((i + 1) * (0.21 + j * 0.17)) + 0.1 * Math.cos(i * 0.31 + j),
  ));
}

function knownTransform([a, b, c, d]: readonly number[]): number[] {
  // Three axis-mixing planes and one reflection; inverse differs from forward.
  const p = 0.6 * a - 0.8 * b;
  const q = 0.8 * a + 0.6 * b;
  const r = (c + d) * Math.SQRT1_2;
  const s = (c - d) * Math.SQRT1_2;
  return [(p + r) * Math.SQRT1_2, q, (r - p) * Math.SQRT1_2, s];
}

function assertVectorNear(actual: readonly number[], expected: readonly number[], tol = 1e-9): void {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= tol, `${actual[i]} ≉ ${expected[i]} at ${i}`);
  }
}

for (const count of [400, 800]) {
  test(`fits a nontrivial forward and inverse alignment from ${count} anchors`, () => {
    const source = anchors(count);
    // Vary vector magnitudes independently; the migration is a cosine fit.
    const target = source.map((sourceRow, i) => knownTransform(sourceRow).map((v) => v * (i % 5 + 1)));
    const fit = fitEmbeddingRotation(source.map((row) => Float64Array.from(row)), target);
    assert.equal(fit.rank, 4);
    assert.ok(fit.orthogonalityError < 1e-9);
    const heldOut = [[1.25, -3, 2, 0.25], [-0.5, 4, 3, -1]];
    const actual = heldOut.map((row) => translateEmbedding(row, fit.rotation));
    const expected = heldOut.map(knownTransform);
    assertVectorNear(actual[0], expected[0]);
    assertVectorNear(translateEmbedding(actual[1], fit.rotation, "target-to-source"), heldOut[1]);
    assert.equal(verifyCosinePreservation(fit.rotation, heldOut).ok, true);
    assert.equal(verifyCrossEmbedderAlignment(fit.rotation, heldOut, expected, 0.999999).ok, true);
    assert.equal(verifyCrossEmbedderAlignment(fit.rotation, heldOut, [...expected].reverse(), 0.999999).ok, false);
  });
}

test("completes a rank-deficient rotation without changing the constrained direction", () => {
  const source = Array.from({ length: 400 }, () => [1, 2, 0]);
  const target = source.map(() => [0, 1, 2]);
  const { rotation, rank } = fitEmbeddingRotation(source, target);
  assert.equal(rank, 1);
  assertVectorNear(translateEmbedding(source[0], rotation), target[0]);
  assert.ok(rotationOrthogonalityError(rotation) < 1e-9);
  assert.equal(verifyCosinePreservation(rotation, [[1, 1, 1], [2, -1, 3], [0, 0, 1]]).ok, true);
});

test("refuses a zero cross-covariance instead of publishing an arbitrary fit", () => {
  const source = Array.from({ length: 400 }, () => [1, 0]);
  const target = source.map((_, i) => [i % 2 ? 1 : -1, 0]);
  assert.throws(() => fitEmbeddingRotation(source, target), /no cross-space alignment signal/);
});

test("fails closed on anchor counts, dimensions, zero and non-finite coordinates", () => {
  const valid = anchors(400);
  assert.throws(() => fitEmbeddingRotation(valid.slice(1), valid.slice(1)), /400–800/);
  assert.throws(() => fitEmbeddingRotation(anchors(801), anchors(801)), /400–800/);
  assert.throws(() => fitEmbeddingRotation(valid, valid.slice(1)), /matched/);
  const withInvalid = (row: number[]) => [...valid.slice(0, -1), row];
  assert.throws(() => fitEmbeddingRotation(valid, withInvalid([1, 2, 3])), /dimension mismatch/);
  assert.throws(() => fitEmbeddingRotation(withInvalid([1, 2, NaN, 4]), valid), /non-finite/);
  assert.throws(() => fitEmbeddingRotation(valid, withInvalid([1, 2, Infinity, 4])), /non-finite/);
  assert.throws(() => fitEmbeddingRotation(valid, withInvalid([0, 0, 0, 0])), /zero embedding/);
  assert.throws(() => translateEmbedding([1, 2, 3], [[1]]), /dimension mismatch/);
  assert.throws(() => translateEmbedding([NaN], [[1]]), /non-finite/);
});

test("cosine verification detects a distortion and handles finite extreme magnitudes", () => {
  assert.equal(verifyCosinePreservation([[1, 0], [0, 4]], [[1, 0], [1, 1]]).ok, false);
  const rotation = [[0, 1], [-1, 0]];
  assert.equal(verifyCosinePreservation(rotation, [[1e308, 1e308], [5e-324, 5e-324]]).ok, true);
  assertVectorNear(translateEmbedding([1e308, -1e308], rotation), [1e308, 1e308]);
  assert.throws(() => verifyCosinePreservation(rotation, [[1, 1], [0, 0]]), /zero embedding/);
  assert.throws(() => verifyCosinePreservation(rotation, [[1, 1], [1, 0]], Infinity), /tolerance/);
});

const vote = (candidate: string, confidence = 1): HysteresisObservation => ({ candidate, confidence });

test("a contradiction needs three qualified votes including at startup and at c_crit", () => {
  const initial = createHysteresisState("incumbent");
  const first = observeHysteresis(initial, vote("contradiction"));
  const second = observeHysteresis(first.state, vote("contradiction"));
  const weak = observeHysteresis(second.state, vote("contradiction", 0.499));
  for (const update of [first, second, weak]) {
    assert.equal(update.changed, false);
    assert.equal(update.state.durable, "incumbent");
  }
  assert.deepEqual(initial.window, []);
  assert.deepEqual(weak.state.window, ["contradiction", "contradiction", null]);
  const qualified = observeHysteresis(weak.state, vote("contradiction", 0.50));
  assert.deepEqual(qualified, { state: { durable: "contradiction", window: [] }, changed: true });
  const reverse = observeHysteresis(observeHysteresis(qualified.state, vote("incumbent")).state, vote("incumbent"));
  assert.equal(reverse.changed, false);
  assert.equal(reverse.state.durable, "contradiction");
  assert.equal(observeHysteresis(reverse.state, vote("incumbent")).state.durable, "incumbent");
});

test("ages out evidence at five observations and does not pool distinct preferences", () => {
  let state = createHysteresisState("current");
  for (const observation of [vote("a"), vote("a"), vote("b"), vote("b"), vote("a", 0.1), vote("c")]) {
    const update = observeHysteresis(state, observation);
    assert.equal(update.changed, false);
    state = update.state;
  }
  assert.deepEqual(state.window, ["a", "b", "b", null, "c"]);
  const next = observeHysteresis(state, vote("a"));
  assert.equal(next.changed, false);
  assert.deepEqual(next.state.window, ["b", "b", null, "c", "a"]);
  // The first b ages out as each new vote arrives. Only the third b in
  // the fresh sequence produces a majority.
  state = next.state;
  for (let i = 0; i < 3; i++) {
    const update = observeHysteresis(state, vote("b"));
    assert.equal(update.changed, i === 2);
    state = update.state;
  }
  assert.equal(state.durable, "b");
});

test("invalid observations or state do not update a durable value", () => {
  const state = createHysteresisState("current");
  for (const confidence of [NaN, Infinity, -0.1, 1.1]) {
    assert.throws(() => observeHysteresis(state, vote("other", confidence)), /confidence/);
  }
  assert.throws(() => observeHysteresis(state, vote(" ")), /candidate/);
  assert.throws(() => observeHysteresis({ durable: "current", window: Array(6).fill("other") }, vote("other")), /window/);
  assert.deepEqual(state, { durable: "current", window: [] });
});
