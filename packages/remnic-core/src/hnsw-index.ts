/**
 * In-memory HNSW (hierarchical navigable small world) approximate
 * nearest-neighbor index over cosine distance (issue #3867).
 *
 * Pure TypeScript — no native modules or new dependencies. Used by
 * `EmbeddingFallback.search()` behind `embeddingAnnIndexEnabled` to replace
 * the O(N) exact scan over the JSON embedding index (~295k entries in large
 * deployments) with an approximate candidate set that the caller then
 * rescores with the exact cosine function, keeping the emitted ordering
 * contract identical to the brute-force path.
 *
 * Parameters follow the common defaults: M=16, M0=2*M, efConstruction=200.
 * Level assignment uses a seeded mulberry32 PRNG, so a given insertion order
 * builds a deterministic graph (tests rely on this).
 */

export interface HnswIndexOptions {
  /** Max neighbors per node above layer 0. Layer 0 uses 2*M. Default 16. */
  m?: number;
  /** Candidate pool width during insertion. Default 200. */
  efConstruction?: number;
  /** PRNG seed for level assignment. Default fixed: deterministic builds. */
  seed?: number;
}

/** One ANN hit. `order` is the insertion index (index.entries key order). */
export interface HnswHit {
  id: string;
  order: number;
  /** Cosine distance (1 - cosine similarity) over normalized vectors. */
  distance: number;
}

interface HnswNode {
  id: string;
  /** L2-normalized copy of the inserted vector. */
  vector: Float32Array;
  /** links[layer] holds neighbor node indices for layers 0..level. */
  links: number[][];
}

interface HeapItem {
  node: number;
  dist: number;
}

/** Binary heap of {node, dist}; `furthestFirst` pops the largest dist. */
class DistHeap {
  private readonly items: HeapItem[] = [];

  constructor(private readonly furthestFirst: boolean) {}

  get size(): number {
    return this.items.length;
  }

  peek(): HeapItem | undefined {
    return this.items[0];
  }

  push(item: HeapItem): void {
    this.items.push(item);
    let i = this.items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.before(this.items[i], this.items[parent])) break;
      this.items[i] = this.items[parent];
      this.items[parent] = item;
      i = parent;
    }
  }

  pop(): HeapItem | undefined {
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0 && last !== undefined) {
      this.items[0] = last;
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        const right = left + 1;
        let best = i;
        if (left < this.items.length && this.before(this.items[left], this.items[best])) best = left;
        if (right < this.items.length && this.before(this.items[right], this.items[best])) best = right;
        if (best === i) break;
        // items[i] currently holds `last`; move the better child up and
        // sink `last` into the child's slot.
        this.items[i] = this.items[best];
        this.items[best] = last;
        i = best;
      }
    }
    return top;
  }

  /** Drain all items ordered best-first (closest when !furthestFirst). */
  drain(): HeapItem[] {
    const out: HeapItem[] = [];
    for (;;) {
      const item = this.pop();
      if (item === undefined) return out;
      out.push(item);
    }
  }

  private before(a: HeapItem, b: HeapItem): boolean {
    if (a.dist !== b.dist) {
      return this.furthestFirst ? a.dist > b.dist : a.dist < b.dist;
    }
    // Deterministic tie-break on node index.
    return a.node < b.node;
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** L2-normalized copy; a zero-norm input stays a zero vector. */
function normalizeVector(vector: ArrayLike<number>): Float32Array {
  const out = new Float32Array(vector.length);
  let norm = 0;
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i] ?? 0;
    out[i] = v;
    norm += v * v;
  }
  if (norm > 0 && Number.isFinite(norm)) {
    const inv = 1 / Math.sqrt(norm);
    for (let i = 0; i < out.length; i++) out[i] *= inv;
  }
  return out;
}

/** Cosine distance over the shared prefix length, like the exact scan. */
function cosineDistance(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  return 1 - dot;
}

export class HnswIndex {
  private readonly m: number;
  private readonly m0: number;
  private readonly efConstruction: number;
  private readonly levelMultiplier: number;
  private readonly rng: () => number;
  private readonly nodes: HnswNode[] = [];
  private entryPoint = -1;
  private maxLevel = -1;

  constructor(options: HnswIndexOptions = {}) {
    this.m = Math.max(2, Math.floor(options.m ?? 16));
    this.m0 = this.m * 2;
    this.efConstruction = Math.max(this.m, Math.floor(options.efConstruction ?? 200));
    this.levelMultiplier = 1 / Math.log(this.m);
    this.rng = mulberry32(options.seed ?? 0x9e3779b9);
  }

  get size(): number {
    return this.nodes.length;
  }

  /** Build an index over `{id: {vector}}` entries in Object.keys order. */
  static build(
    entries: Record<string, { vector: ArrayLike<number> }>,
    options: HnswIndexOptions = {},
  ): HnswIndex {
    const index = new HnswIndex(options);
    for (const id of Object.keys(entries)) {
      index.add(id, entries[id].vector);
    }
    return index;
  }

  add(id: string, vector: ArrayLike<number>): void {
    const nodeIdx = this.nodes.length;
    const node: HnswNode = {
      id,
      vector: normalizeVector(vector),
      links: [],
    };
    this.nodes.push(node);
    const level = this.randomLevel();
    for (let l = 0; l <= level; l++) node.links[l] = [];

    if (this.entryPoint === -1) {
      this.entryPoint = nodeIdx;
      this.maxLevel = level;
      return;
    }

    // Greedy descent from the entry point down to level+1.
    let ep = this.entryPoint;
    for (let l = this.maxLevel; l > level; l--) {
      ep = this.closestInLayer(node.vector, ep, l);
    }

    const topShared = Math.min(this.maxLevel, level);
    let entryPoints: number[] = [ep];
    for (let l = topShared; l >= 0; l--) {
      const found = this.searchLayer(node.vector, entryPoints, this.efConstruction, l);
      const maxM = l === 0 ? this.m0 : this.m;
      node.links[l] = this.selectNeighbors(found, maxM);
      for (const nb of node.links[l]) {
        const nNode = this.nodes[nb];
        const list = nNode.links[l] ?? (nNode.links[l] = []);
        list.push(nodeIdx);
        if (list.length > maxM) {
          nNode.links[l] = this.pruneNeighbors(nNode.vector, list, maxM);
        }
      }
      entryPoints = found.map((f) => f.node);
    }

    if (level > this.maxLevel) {
      this.entryPoint = nodeIdx;
      this.maxLevel = level;
    }
  }

  /**
   * Approximate top-`k` by cosine distance. `ef` widens the layer-0 candidate
   * pool (default 64); ef is clamped to at least `k`. `order` on each hit is
   * the insertion index so callers can restore index ordering for exact
   * rescore ties.
   */
  search(query: ArrayLike<number>, k: number, ef?: number): HnswHit[] {
    if (k <= 0 || this.entryPoint === -1) return [];
    const q = normalizeVector(query);
    let ep = this.entryPoint;
    for (let l = this.maxLevel; l > 0; l--) {
      ep = this.closestInLayer(q, ep, l);
    }
    const width = Math.min(this.nodes.length, Math.max(ef ?? 64, k));
    const found = this.searchLayer(q, [ep], width, 0);
    return found.slice(0, k).map((f) => ({
      id: this.nodes[f.node].id,
      order: f.node,
      distance: f.dist,
    }));
  }

  private randomLevel(): number {
    const u = this.rng();
    // -ln(u) * mL; guard u=0 (rng returns [0,1) so u can be exactly 0).
    return Math.floor(-Math.log(u > 0 ? u : Number.MIN_VALUE) * this.levelMultiplier);
  }

  /** Greedy nearest-neighbor walk at one layer. */
  private closestInLayer(query: Float32Array, entry: number, layer: number): number {
    let best = entry;
    let bestDist = cosineDistance(query, this.nodes[best].vector);
    let improved = true;
    while (improved) {
      improved = false;
      for (const n of this.nodes[best].links[layer] ?? []) {
        const d = cosineDistance(query, this.nodes[n].vector);
        if (d < bestDist) {
          best = n;
          bestDist = d;
          improved = true;
        }
      }
    }
    return best;
  }

  /**
   * Best-first layer search: `candidates` explores closest-first,
   * `results` is bounded to `ef` furthest-first. Returns hits sorted by
   * (distance asc, node index asc).
   */
  private searchLayer(
    query: Float32Array,
    entryPoints: readonly number[],
    ef: number,
    layer: number,
  ): HeapItem[] {
    const visited = new Set<number>();
    const candidates = new DistHeap(false);
    const results = new DistHeap(true);
    for (const ep of entryPoints) {
      if (visited.has(ep)) continue;
      visited.add(ep);
      const d = cosineDistance(query, this.nodes[ep].vector);
      candidates.push({ node: ep, dist: d });
      results.push({ node: ep, dist: d });
    }
    while (candidates.size > 0) {
      const c = candidates.pop();
      if (c === undefined) break;
      const furthest = results.peek();
      if (results.size >= ef && furthest !== undefined && c.dist > furthest.dist) break;
      for (const e of this.nodes[c.node].links[layer] ?? []) {
        if (visited.has(e)) continue;
        visited.add(e);
        const d = cosineDistance(query, this.nodes[e].vector);
        const top = results.peek();
        if (results.size < ef || (top !== undefined && d < top.dist)) {
          candidates.push({ node: e, dist: d });
          results.push({ node: e, dist: d });
          if (results.size > ef) results.pop();
        }
      }
    }
    const out = results.drain();
    out.sort((a, b) => a.dist - b.dist || a.node - b.node);
    return out;
  }

  /**
   * Diversity heuristic (hnswlib heuristic2): keep a candidate only when it
   * is closer to the subject than to every already-selected neighbor.
   * `candidates` must be sorted by distance to the subject ascending.
   */
  private selectNeighbors(candidates: HeapItem[], maxM: number): number[] {
    const selected: HeapItem[] = [];
    for (const c of candidates) {
      if (selected.length >= maxM) break;
      let good = true;
      for (const s of selected) {
        if (cosineDistance(this.nodes[c.node].vector, this.nodes[s.node].vector) < c.dist) {
          good = false;
          break;
        }
      }
      if (good) selected.push(c);
    }
    return selected.map((s) => s.node);
  }

  /** Shrink a node's neighbor list back to maxM using the same heuristic. */
  private pruneNeighbors(subject: Float32Array, list: number[], maxM: number): number[] {
    const rescored = list.map((i) => ({
      node: i,
      dist: cosineDistance(subject, this.nodes[i].vector),
    }));
    rescored.sort((a, b) => a.dist - b.dist || a.node - b.node);
    return this.selectNeighbors(rescored, maxM);
  }
}
