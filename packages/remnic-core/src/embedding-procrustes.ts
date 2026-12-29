/** Orthogonal alignment for same-width embedding migrations. No provider or index I/O. */
export type EmbeddingVector = ArrayLike<number>;
export type EmbeddingRotation = readonly (readonly number[])[];

export interface EmbeddingAlignment {
  /** Row-vector convention: target ≈ source × rotation. The inverse is its transpose. */
  readonly rotation: EmbeddingRotation;
  /** Directions constrained by the paired anchors; the orthogonal complement is arbitrary. */
  readonly rank: number;
  readonly orthogonalityError: number;
}

const MIN_ANCHORS = 400;
const MAX_ANCHORS = 800;
const JACOBI_SWEEPS = 64;
const JACOBI_TOLERANCE = 1e-12;
const ORTHOGONALITY_TOLERANCE = 1e-7;

function dot(a: EmbeddingVector, b: EmbeddingVector): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

function vectorScale(vector: EmbeddingVector, dimension: number): number {
  if (!Number.isSafeInteger(dimension) || dimension < 1 || vector.length !== dimension) {
    throw new RangeError(`embedding dimension mismatch: expected ${dimension}, got ${vector.length}`);
  }
  let scale = 0;
  for (let i = 0; i < dimension; i++) {
    if (!Number.isFinite(vector[i])) throw new RangeError(`non-finite embedding coordinate ${i}`);
    scale = Math.max(scale, Math.abs(vector[i]));
  }
  return scale;
}

function unit(vector: EmbeddingVector, dimension: number): Float64Array {
  const scale = vectorScale(vector, dimension);
  if (scale === 0) throw new RangeError("cosine is undefined for a zero embedding");
  const scaled = Float64Array.from({ length: dimension }, (_, i) => vector[i] / scale);
  const norm = Math.sqrt(dot(scaled, scaled));
  for (let i = 0; i < dimension; i++) scaled[i] /= norm;
  return scaled;
}

function squareMatrixSize(rotation: EmbeddingRotation): number {
  const dimension = rotation.length;
  if (dimension === 0 || rotation.some((row) => row.length !== dimension)) {
    throw new RangeError("embedding rotation must be a non-empty square matrix");
  }
  return dimension;
}

/** Maximum entrywise deviation of R Rᵀ from identity. */
export function rotationOrthogonalityError(rotation: EmbeddingRotation): number {
  const dimension = squareMatrixSize(rotation);
  let error = 0;
  for (let i = 0; i < dimension; i++) {
    for (let j = 0; j <= i; j++) {
      const diff = dot(rotation[i], rotation[j]) - Number(i === j);
      if (!Number.isFinite(diff)) throw new RangeError("non-finite rotation product");
      error = Math.max(error, Math.abs(diff));
    }
  }
  return error;
}

/** One-sided cyclic Jacobi SVD. Columns of C V become mutually orthogonal. */
function jacobiSvd(columns: Float64Array[]) {
  const dimension = columns.length;
  const right = Array.from({ length: dimension }, (_, i) => {
    const basis = new Float64Array(dimension);
    basis[i] = 1;
    return basis;
  });
  const normSquared = columns.map((column) => dot(column, column));
  const maxNorm = Math.sqrt(normSquared.reduce((max, value) => Math.max(max, value), 0));
  const zeroNorm = maxNorm * dimension * 8 * Number.EPSILON;
  for (let sweep = 0; sweep < JACOBI_SWEEPS; sweep++) {
    let changed = false;
    for (let p = 0; p < dimension; p++) {
      for (let q = p + 1; q < dimension; q++) {
        const aa = normSquared[p];
        const bb = normSquared[q];
        if (Math.min(aa, bb) <= zeroNorm * zeroNorm) continue;
        const a = columns[p];
        const b = columns[q];
        const ab = dot(a, b);
        if (Math.abs(ab) <= JACOBI_TOLERANCE * Math.sqrt(aa * bb)) continue;
        const tau = (bb - aa) / (2 * ab);
        const t = (tau < 0 ? -1 : 1) / (Math.abs(tau) + Math.hypot(1, tau));
        const c = 1 / Math.hypot(1, t);
        const s = t * c;
        const vp = right[p];
        const vq = right[q];
        let nextAA = 0;
        let nextBB = 0;
        for (let i = 0; i < dimension; i++) {
          const x = a[i];
          const y = b[i];
          a[i] = c * x - s * y;
          b[i] = s * x + c * y;
          nextAA += a[i] * a[i];
          nextBB += b[i] * b[i];
          const vx = vp[i];
          vp[i] = c * vx - s * vq[i];
          vq[i] = s * vx + c * vq[i];
        }
        normSquared[p] = nextAA;
        normSquared[q] = nextBB;
        changed = true;
      }
    }
    if (!changed) return { right, zeroNorm };
  }
  throw new RangeError("embedding Procrustes SVD did not converge");
}

/** Fill unconstrained left singular vectors without rotating the observed ones. */
function completeLeftBasis(columns: Float64Array[], zeroNorm: number): number {
  const dimension = columns.length;
  const basis: Float64Array[] = [];
  const missing: number[] = [];
  for (let j = 0; j < dimension; j++) {
    const col = columns[j];
    const norm = Math.sqrt(dot(col, col));
    if (norm <= zeroNorm) {
      missing.push(j);
    } else {
      for (let i = 0; i < dimension; i++) col[i] /= norm;
      basis.push(col);
    }
  }
  const rank = basis.length;
  if (rank === 0) throw new RangeError("embedding anchors have no cross-space alignment signal");
  for (let axis = 0; axis < dimension && basis.length < dimension; axis++) {
    const candidate = columns[missing[basis.length - rank]];
    candidate.fill(0);
    candidate[axis] = 1;
    // A second modified Gram–Schmidt pass suppresses cancellation near the span.
    for (let pass = 0; pass < 2; pass++) {
      for (const col of basis) {
        const projection = dot(candidate, col);
        for (let i = 0; i < dimension; i++) candidate[i] -= projection * col[i];
      }
    }
    const norm = Math.sqrt(dot(candidate, candidate));
    if (norm <= 1e-8) continue;
    for (let i = 0; i < dimension; i++) candidate[i] /= norm;
    basis.push(candidate);
  }
  if (basis.length !== dimension) throw new RangeError("could not complete embedding rotation");
  return rank;
}

/**
 * Fit R = U Vᵀ to the SVD of XᵀY over 400–800 matched anchors (same texts in order).
 * Fit uses unit rows so each pair counts equally in the cosine objective. Reflections
 * are allowed. An orthogonal completion preserves geometry even when rank is low,
 * but only independent cross-provider holdouts can qualify the fit for cutover.
 */
export function fitEmbeddingRotation(
  source: readonly EmbeddingVector[],
  target: readonly EmbeddingVector[],
): EmbeddingAlignment {
  if (source.length !== target.length || source.length < MIN_ANCHORS || source.length > MAX_ANCHORS) {
    throw new RangeError(`expected ${MIN_ANCHORS}–${MAX_ANCHORS} matched embedding anchor pairs`);
  }
  const dimension = source[0].length;
  const x = source.map((row) => unit(row, dimension));
  const y = target.map((row) => unit(row, dimension));
  const left = Array.from({ length: dimension }, () => new Float64Array(dimension));
  for (let k = 0; k < source.length; k++) {
    for (let j = 0; j < dimension; j++) {
      const column = left[j];
      const weight = y[k][j];
      for (let i = 0; i < dimension; i++) column[i] += x[k][i] * weight;
    }
  }
  const { right, zeroNorm } = jacobiSvd(left);
  const rank = completeLeftBasis(left, zeroNorm);
  const rotation = Array.from({ length: dimension }, (_, i) => {
    const row = new Array<number>(dimension).fill(0);
    for (let k = 0; k < dimension; k++) {
      const weight = left[k][i];
      for (let j = 0; j < dimension; j++) row[j] += weight * right[k][j];
    }
    return Object.freeze(row);
  });
  const orthogonalityError = rotationOrthogonalityError(rotation);
  if (orthogonalityError > ORTHOGONALITY_TOLERANCE) {
    throw new RangeError(`embedding rotation fails orthogonality: ${orthogonalityError}`);
  }
  return { rotation: Object.freeze(rotation), rank, orthogonalityError };
}

/** Apply R (or Rᵀ for a new query against the old index), preserving vector scale. */
export function translateEmbedding(
  vector: EmbeddingVector,
  rotation: EmbeddingRotation,
  direction: "source-to-target" | "target-to-source" = "source-to-target",
): number[] {
  const dimension = squareMatrixSize(rotation);
  const scale = vectorScale(vector, dimension);
  const scaled = scale === 0 ? vector : Array.from({ length: dimension }, (_, i) => vector[i] / scale);
  const result = new Array<number>(dimension).fill(0);
  for (let i = 0; i < dimension; i++) {
    for (let j = 0; j < dimension; j++) {
      const coefficient = direction === "target-to-source" ? rotation[j][i] : rotation[i][j];
      result[j] += scaled[i] * coefficient;
    }
  }
  for (let i = 0; i < dimension; i++) {
    result[i] *= scale;
    if (!Number.isFinite(result[i])) throw new RangeError("non-finite translated embedding");
  }
  return result;
}

/** Check geometry within one space, independently of provider-to-provider fit. */
export function verifyCosinePreservation(
  rotation: EmbeddingRotation,
  samples: readonly EmbeddingVector[],
  tolerance = ORTHOGONALITY_TOLERANCE,
) {
  const dimension = squareMatrixSize(rotation);
  if (samples.length < 2 || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new RangeError("cosine verification needs two or more samples and a finite nonnegative tolerance");
  }
  const before = samples.map((sample) => unit(sample, dimension));
  const after = before.map((sample) => unit(translateEmbedding(sample, rotation), dimension));
  let maxError = 0;
  for (let i = 0; i < before.length; i++) {
    for (let j = 0; j < i; j++) {
      maxError = Math.max(maxError, Math.abs(dot(before[i], before[j]) - dot(after[i], after[j])));
    }
  }
  return { ok: maxError <= tolerance, maxError };
}

/** Check corresponding held-out vectors across providers before using the fit. */
export function verifyCrossEmbedderAlignment(
  rotation: EmbeddingRotation,
  source: readonly EmbeddingVector[],
  target: readonly EmbeddingVector[],
  minimumCosine: number,
) {
  const dimension = squareMatrixSize(rotation);
  if (source.length === 0 || source.length !== target.length || !Number.isFinite(minimumCosine) ||
      minimumCosine < -1 || minimumCosine > 1) {
    throw new RangeError("cross-embedder verification needs matched holdouts and a cosine in [-1, 1]");
  }
  let minCosine = 1;
  for (let i = 0; i < source.length; i++) {
    const mapped = unit(translateEmbedding(unit(source[i], dimension), rotation), dimension);
    minCosine = Math.min(minCosine, Math.max(-1, dot(mapped, unit(target[i], dimension))));
  }
  return { ok: minCosine >= minimumCosine, minCosine };
}
