export const HARMONIC_READ_BATCH_SIZE = 50;

export async function mapInBatches<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  for (let i = 0; i < items.length; i += HARMONIC_READ_BATCH_SIZE) {
    // allSettled so a rejection waits for the batch's in-flight work to
    // finish — the caller never observes the error while a sibling write
    // can still land (Promise.all would reject mid-flight).
    const settled = await Promise.allSettled(items.slice(i, i + HARMONIC_READ_BATCH_SIZE).map(fn));
    for (let j = 0; j < settled.length; j++) {
      const r = settled[j];
      if (r === undefined) continue;
      if (r.status === "rejected") throw r.reason;
      results[i + j] = r.value;
    }
  }
  return results;
}
