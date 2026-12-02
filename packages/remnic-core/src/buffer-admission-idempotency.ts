/** Fields on {@link BufferState} used by observe-buffer idempotency (#3368). */
export interface BufferAdmissionIdempotencyState {
  admissionIdempotency?: Record<string, number>;
  admissionIdempotencyOrder?: string[];
}
/**
 * FIFO bound on recorded observe-buffer admission keys per session buffer.
 * 4096 retains the most recent keys per session — roughly two
 * hours at typical capture load. A replay of more than 4096 keys for one
 * session still evicts its oldest keys, so a complete 5000-entry outbox
 * replay for a single hot session is not guaranteed; the previous
 * 512-entry ring only covered about fifteen minutes, so any drain outage
 * longer than that made duplicate captures likely once replay caught up.
 */
export const BUFFER_ADMISSION_IDEMPOTENCY_CAP = 4096;

/** Client observe idempotency keys are namespaced by durable capture scope. */
export function scopeObserveBufferAdmissionIdempotencyKey(input: {
  sessionKey: string;
  writeNamespace: string;
  principal?: string;
  clientKey: string;
}): string {
  const principal = input.principal?.trim() ?? "";
  const client = input.clientKey.trim();
  return `obs\u001f${input.writeNamespace}\u001f${principal}\u001f${input.sessionKey}\u001e${client}`;
}

export function ensureAdmissionIdempotencyMap(state: BufferAdmissionIdempotencyState): Record<string, number> {
  const existing = state.admissionIdempotency;
  if (existing && Object.getPrototypeOf(existing) === null) return existing;
  // SAFETY: prototype-free map contract for observe idempotency keys (#3368).
  const map = Object.create(null) as Record<string, number>;
  if (existing) {
    for (const key of Object.keys(existing)) {
      if (Object.hasOwn(existing, key)) map[key] = existing[key]!;
    }
  }
  state.admissionIdempotency = map;
  return map;
}

/**
 * Derived membership index for {@link ensureAdmissionIdempotencyOrder}'s array,
 * keyed on the state object (never persisted — the on-disk format stays
 * {keys, order}). Mirrors the order array and the map's key count, so the
 * healthy path is O(1): the old code ran an `order.includes` scan over every
 * map key on EVERY observe — O(n²) once the ring widened to 4096 keys
 * (COS-825 CPU profile: 6.1% self time in this reconcile alone).
 *
 * The map and order can legitimately diverge only on restore (an order array
 * that predates some map keys), so reconciliation runs when the cached map
 * size and the order length disagree — the prescribed heuristic. A
 * same-length but different-membership order (hand corruption) is tolerated
 * until the next membership change, matching the prescription; the map, not
 * the order, stays authoritative for dedup questions.
 */
const admissionIdempotencyOrderIndex = new WeakMap<
  BufferAdmissionIdempotencyState,
  { set: Set<string>; mapSize: number }
>();

function reconcileAdmissionIdempotencyIndex(
  state: BufferAdmissionIdempotencyState,
  order: string[],
  map: Record<string, number> | undefined,
): { set: Set<string>; mapSize: number } {
  const set = new Set(order);
  let mapSize = 0;
  if (map) {
    for (const key of Object.keys(map)) {
      if (!Object.hasOwn(map, key)) continue;
      mapSize++;
      if (!set.has(key)) {
        order.push(key);
        set.add(key);
      }
    }
  }
  const entry = { set, mapSize };
  admissionIdempotencyOrderIndex.set(state, entry);
  return entry;
}

function admissionIdempotencyIndexFor(
  state: BufferAdmissionIdempotencyState,
  order: string[],
  map: Record<string, number> | undefined,
): { set: Set<string>; mapSize: number } {
  const entry = admissionIdempotencyOrderIndex.get(state);
  if (entry && entry.mapSize === order.length) return entry;
  return reconcileAdmissionIdempotencyIndex(state, order, map);
}

export function ensureAdmissionIdempotencyOrder(state: BufferAdmissionIdempotencyState): string[] {
  if (!state.admissionIdempotencyOrder) {
    state.admissionIdempotencyOrder = [];
  }
  admissionIdempotencyIndexFor(state, state.admissionIdempotencyOrder, state.admissionIdempotency);
  return state.admissionIdempotencyOrder;
}

export function hasBufferedAdmissionIdempotencyKey(state: BufferAdmissionIdempotencyState, key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  const map = state.admissionIdempotency;
  return map !== undefined && Object.hasOwn(map, trimmed);
}

export function recordBufferedAdmissionIdempotencyKey(state: BufferAdmissionIdempotencyState, key: string, turnCount: number): void {
  const trimmed = key.trim();
  if (!trimmed || turnCount <= 0) return;
  const map = ensureAdmissionIdempotencyMap(state);
  const order = ensureAdmissionIdempotencyOrder(state);
  const { set, mapSize } = admissionIdempotencyIndexFor(state, order, map);
  const wasMapKey = Object.hasOwn(map, trimmed);
  map[trimmed] = turnCount;
  if (!set.has(trimmed)) {
    order.push(trimmed);
    set.add(trimmed);
  }
  const index = admissionIdempotencyOrderIndex.get(state)!;
  index.mapSize = mapSize + (wasMapKey ? 0 : 1);
  while (order.length > BUFFER_ADMISSION_IDEMPOTENCY_CAP) {
    const evicted = order.shift();
    if (evicted !== undefined) {
      set.delete(evicted);
      delete map[evicted];
      index.mapSize--;
    }
  }
}
