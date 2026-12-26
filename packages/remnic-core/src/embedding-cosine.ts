/** Prepare one query; index vectors are immutable and replaced on update. */
export function prepareEmbeddingCosine(
  query: readonly number[],
  indexNorms: WeakMap<readonly number[], number>,
): (vector: readonly number[]) => number {
  let querySquares = 0;
  for (let i = 0; i < query.length; i++) {
    const value = query[i] ?? 0;
    querySquares += value * value;
  }
  const queryNorm = Math.sqrt(querySquares);

  return (vector) => {
    // Legacy indexes can mix dimensions. A full-vector norm is not valid
    // for the shared-prefix comparison in that case.
    if (vector.length !== query.length) return sharedPrefixCosine(query, vector);

    let vectorNorm = indexNorms.get(vector);
    let dot = 0;
    if (vectorNorm === undefined) {
      let vectorSquares = 0;
      for (let i = 0; i < query.length; i++) {
        const value = vector[i] ?? 0;
        dot += (query[i] ?? 0) * value;
        vectorSquares += value * value;
      }
      vectorNorm = Math.sqrt(vectorSquares);
      indexNorms.set(vector, vectorNorm);
    } else {
      for (let i = 0; i < query.length; i++) {
        dot += (query[i] ?? 0) * (vector[i] ?? 0);
      }
    }

    const denom = queryNorm * vectorNorm;
    return denom === 0 ? 0 : dot / denom;
  };
}

function sharedPrefixCosine(query: readonly number[], vector: readonly number[]): number {
  const length = Math.min(query.length, vector.length);
  let dot = 0;
  let querySquares = 0;
  let vectorSquares = 0;
  for (let i = 0; i < length; i++) {
    const a = query[i] ?? 0;
    const b = vector[i] ?? 0;
    dot += a * b;
    querySquares += a * a;
    vectorSquares += b * b;
  }
  const denom = Math.sqrt(querySquares) * Math.sqrt(vectorSquares);
  return denom === 0 ? 0 : dot / denom;
}
