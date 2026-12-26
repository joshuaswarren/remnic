/**
 * Cluster-conditioned Semantic Canonicalization (CSC).
 *
 * WB #377 / T-MEM transfer (issue #17819 PR-B1): before dedup and slot
 * assignment, a batch of candidate facts is canonicalized conditioned on
 * the similarity cluster it belongs to. Facts that describe the same
 * subject/predicate with different surface spellings collapse onto one
 * cluster-accepted canonical string, so downstream dedup sees one fact,
 * not N paraphrases.
 *
 * Pipeline (deterministic, offline — no model calls):
 *
 *   1. Embed each fact (caller supplies `z_i`; this module never invokes
 *      an embedder — the port stays decoupled from embedding backends).
 *   2. Build the mutual-kNN graph: an edge (i, j) exists iff j is among
 *      i's k nearest neighbors AND i is among j's AND cos(z_i, z_j) >=
 *      `similarityThreshold`.
 *   3. Partition the graph into clusters via connected components.
 *      T-MEM maximizes modularity; this port deliberately uses the
 *      deterministic component partition so identical inputs always
 *      produce identical clusters.
 *   4. Each cluster maintains a canonicalization history
 *      Λ = (S, P, O): per field, normalized forms elect canonical
 *      strings in input order, and a later member's field rewrites to
 *      an elected form only when the two are alias forms — one is a
 *      tokenwise abbreviation of the other ("josh warren" ~ "joshua
 *      warren"). A genuinely distinct value elects its own canonical
 *      and keeps a distinct key: cluster membership never merges
 *      different claims. A field a member lacks stays empty — a
 *      partial claim is not the same statement.
 *   5. Clusters smaller than `minClusterSize` canonicalize history-free
 *      (each fact keeps its own normalized forms — matching T-MEM's
 *      small-cluster path that skips history-conditioned rewriting).
 *   6. A fact that fails canonicalization falls back to its raw fields
 *      with `canonicalizationApplied: false` — the single-fact fallback
 *      T-MEM uses when a batch extraction fails.
 *
 * Fail-closed bounds: inputs are validated up front — a dimension
 * mismatch, non-finite embedding component, or out-of-range option throws
 * before any canonicalization runs. A zero-norm embedding has undefined
 * cosine similarity; it is scored below the whole cosine range so it can
 * only land in a singleton cluster and never merge facts it cannot
 * represent.
 */

export const CSC_DEFAULT_NEIGHBOR_COUNT = 5;
export const CSC_DEFAULT_SIMILARITY_THRESHOLD = 0.8;
export const CSC_DEFAULT_MIN_CLUSTER_SIZE = 2;

/**
 * A candidate fact for canonicalization. `subject`/`predicate`/`object`
 * carry the fact's structured fields; callers map `ExtractedFact`
 * (`subject`, `structuredAttributes`, `content`) onto this shape. A fact
 * with no structured fields canonicalizes on its `content`.
 */
export interface CscFact {
  id: string;
  content: string;
  subject?: string;
  predicate?: string;
  object?: string;
}

export interface CscOptions {
  /**
   * k for mutual-kNN edge construction. Integer >= 1; clipped to
   * `facts.length - 1` internally. Default {@link CSC_DEFAULT_NEIGHBOR_COUNT}.
   */
  neighborCount?: number;
  /**
   * Cosine-similarity floor theta for a mutual-kNN edge. Finite in
   * [0, 1]. Default {@link CSC_DEFAULT_SIMILARITY_THRESHOLD}.
   */
  similarityThreshold?: number;
  /**
   * Clusters with fewer members canonicalize history-free. Integer >= 1.
   * Default {@link CSC_DEFAULT_MIN_CLUSTER_SIZE}.
   */
  minClusterSize?: number;
  /**
   * Injectable surface normalizer (tests + custom domains). Default:
   * trim, collapse internal whitespace to a single space, lowercase.
   * A throwing normalizer triggers the single-fact fallback.
   */
  normalizer?: (surface: string) => string;
}

export interface CscCluster {
  /** Deterministic index ordered by the cluster's smallest member index. */
  index: number;
  factIds: string[];
  /** True when the cluster fell below `minClusterSize` — no history applied. */
  historyFree: boolean;
  /** Elected canonical forms per field, first-seen order; alias forms rewrite to their elected canonical and never register. */
  anchors: { subjects: string[]; predicates: string[]; objects: string[] };
}

export interface CscCanonicalizedFact {
  id: string;
  clusterIndex: number;
  subject: string;
  predicate: string;
  object: string;
  /**
   * Cluster-conditioned canonical key: `JSON.stringify(["spo", s, p, o])`
   * when the fact carries structured fields, else
   * `JSON.stringify(["raw", content])` — an injective tagged-tuple
   * encoding, so a field containing any separator bytes can never collide
   * with a shifted triple, and a structured key never collides with a
   * content-only one. Raw fields when `canonicalizationApplied` is false.
   */
  canonicalKey: string;
  /** False when the single-fact fallback preserved the raw surface forms. */
  canonicalizationApplied: boolean;
}

export interface CscResult {
  clusters: CscCluster[];
  /** One entry per input fact, in input order. */
  facts: CscCanonicalizedFact[];
}

function cscNormalize(surface: string): string {
  return surface.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Scored for a zero-norm operand: below the whole cosine range [-1, 1],
 * so a zero-norm embedding never clears any `similarityThreshold` in
 * [0, 1] and always ranks last in a kNN list — it can only land in a
 * singleton cluster.
 */
const CSC_ZERO_NORM_SIMILARITY = -2;

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  // Accumulate on max-scaled components: raw products overflow to
  // Infinity for components like 1e200 (dot/norms NaN out), and tiny
  // magnitudes like 1e-200 underflow the norms to 0, which would read as
  // a false zero-norm vector.
  let maxA = 0;
  let maxB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const absA = Math.abs(a[i]!);
    const absB = Math.abs(b[i]!);
    if (absA > maxA) maxA = absA;
    if (absB > maxB) maxB = absB;
  }
  if (maxA === 0 || maxB === 0) return CSC_ZERO_NORM_SIMILARITY;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const ai = a[i]! / maxA;
    const bi = b[i]! / maxB;
    dot += ai * bi;
    normA += ai * ai;
    normB += bi * bi;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Mutual-kNN edges over `embeddings`: (i, j) with i < j iff j is among i's
 * `neighborCount` nearest neighbors AND i is among j's. Similarity ties
 * break by the smaller index first — deterministic.
 */
export function computeCscMutualKnnEdges(
  embeddings: readonly (readonly number[])[],
  neighborCount: number,
): Array<[number, number]> {
  const n = embeddings.length;
  const k = Math.min(neighborCount, Math.max(0, n - 1));
  if (k === 0) return [];
  const neighbors: number[][] = new Array<number[]>(n);
  for (let i = 0; i < n; i += 1) {
    const ranked: Array<{ j: number; sim: number }> = [];
    for (let j = 0; j < n; j += 1) {
      if (j === i) continue;
      ranked.push({ j, sim: cosineSimilarity(embeddings[i]!, embeddings[j]!) });
    }
    ranked.sort((a, b) => (b.sim - a.sim) || (a.j - b.j));
    neighbors[i] = ranked.slice(0, k).map((entry) => entry.j);
  }
  const membership = neighbors.map((list) => new Set(list));
  const edges: Array<[number, number]> = [];
  for (let i = 0; i < n; i += 1) {
    for (const j of neighbors[i]!) {
      if (j > i && membership[j]!.has(i)) edges.push([i, j]);
    }
  }
  return edges;
}

/**
 * Two normalized surface forms are aliases when one token sequence is a
 * tokenwise abbreviation of the other: every token of the shorter form is a
 * character prefix of the same-position token of the longer ("josh warren"
 * ~ "joshua warren", "live in" ~ "lives in", "nyc" ~ "nyc office").
 * Genuinely different values ("austin" vs "dallas") are never aliases, so
 * distinct slot values can never collapse onto one canonical key.
 */
function isAliasForm(a: string, b: string): boolean {
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  const shortTokens = shorter.split(" ");
  const longTokens = longer.split(" ");
  if (shortTokens.length > longTokens.length) return false;
  return shortTokens.every((token, i) => longTokens[i]!.startsWith(token));
}

/** Rewrite `form` onto the first elected form it aliases, else register it as a new elected form. */
function electAliasForm(form: string, elected: string[]): string {
  for (const canonical of elected) {
    if (isAliasForm(form, canonical)) return canonical;
  }
  elected.push(form);
  return form;
}

/**
 * Canonicalize a batch of facts conditioned on their mutual-kNN clusters.
 * Throws on malformed input; per-fact failures degrade to the raw fields.
 */
export function canonicalizeFactsCsc(
  facts: readonly CscFact[],
  embeddings: readonly (readonly number[])[],
  options?: CscOptions,
): CscResult {
  const neighborCount = options?.neighborCount ?? CSC_DEFAULT_NEIGHBOR_COUNT;
  const similarityThreshold = options?.similarityThreshold ?? CSC_DEFAULT_SIMILARITY_THRESHOLD;
  const minClusterSize = options?.minClusterSize ?? CSC_DEFAULT_MIN_CLUSTER_SIZE;
  const normalize = options?.normalizer ?? cscNormalize;

  if (!Number.isInteger(neighborCount) || neighborCount < 1) {
    throw new TypeError(`csc: neighborCount must be an integer >= 1, got ${neighborCount}`);
  }
  if (
    !Number.isFinite(similarityThreshold) ||
    similarityThreshold < 0 ||
    similarityThreshold > 1
  ) {
    throw new TypeError(`csc: similarityThreshold must be finite in [0, 1], got ${similarityThreshold}`);
  }
  if (!Number.isInteger(minClusterSize) || minClusterSize < 1) {
    throw new TypeError(`csc: minClusterSize must be an integer >= 1, got ${minClusterSize}`);
  }
  if (embeddings.length !== facts.length) {
    throw new TypeError(`csc: embeddings.length ${embeddings.length} must equal facts.length ${facts.length}`);
  }
  let dim: number | null = null;
  for (const embedding of embeddings) {
    if (!Array.isArray(embedding) || embedding.length === 0) {
      throw new TypeError("csc: every embedding must be a non-empty number array");
    }
    if (dim === null) dim = embedding.length;
    if (embedding.length !== dim) {
      throw new TypeError("csc: embeddings must share one dimension");
    }
    for (const component of embedding) {
      if (!Number.isFinite(component)) {
        throw new TypeError("csc: embedding components must be finite numbers");
      }
    }
  }
  for (const fact of facts) {
    if (fact.id !== String(fact.id) || fact.id.length === 0) {
      throw new TypeError("csc: every fact needs a non-empty string id");
    }
    if (fact.content !== String(fact.content)) {
      throw new TypeError(`csc: fact ${fact.id} content must be a string`);
    }
  }

  // Mutual-kNN edges filtered by theta, then the deterministic component
  // partition (union over edges).
  const edges = computeCscMutualKnnEdges(embeddings, neighborCount);
  const parent = facts.map((_, i) => i);
  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[x] !== root) {
      const next = parent[x]!;
      parent[x] = root;
      x = next;
    }
    return root;
  };
  for (const [i, j] of edges) {
    if (cosineSimilarity(embeddings[i]!, embeddings[j]!) >= similarityThreshold) {
      const ri = find(i);
      const rj = find(j);
      if (ri !== rj) parent[rj] = ri;
    }
  }

  // Members grouped per component, ordered by first member index.
  const byRoot = new Map<number, number[]>();
  for (let i = 0; i < facts.length; i += 1) {
    const root = find(i);
    const members = byRoot.get(root);
    if (members) members.push(i);
    else byRoot.set(root, [i]);
  }
  const components = [...byRoot.values()].sort((a, b) => a[0]! - b[0]!);

  const clusters: CscCluster[] = [];
  for (const members of components) {
    const index = clusters.length;
    const historyFree = members.length < minClusterSize;
    clusters.push({
      index,
      factIds: members.map((member) => facts[member]!.id),
      historyFree,
      anchors: { subjects: [], predicates: [], objects: [] },
    });
  }

  // Batch-wise canonicalization: facts processed in input order within a
  // cluster; per field the first nonempty normalized form elects a
  // canonical string and later ALIAS forms rewrite onto it, while a
  // distinct value elects its own canonical — the cluster never merges
  // facts that differ in a real slot value.
  const out = new Array<CscCanonicalizedFact>(facts.length);
  for (const [clusterIdx, members] of components.entries()) {
    const historyFree = clusters[clusterIdx]!.historyFree;
    const elected = { subjects: [] as string[], predicates: [] as string[], objects: [] as string[] };
    for (const member of members) {
      const fact = facts[member]!;
      try {
        let subject = fact.subject === undefined ? "" : normalize(fact.subject);
        let predicate = fact.predicate === undefined ? "" : normalize(fact.predicate);
        let object = fact.object === undefined ? "" : normalize(fact.object);
        const hasStructured = subject !== "" || predicate !== "" || object !== "";
        if (!historyFree && hasStructured) {
          // Cluster-conditioned rewrite: a present field maps onto an
          // elected canonical only as an alias form; an absent field stays
          // absent — a partial claim is not the same statement.
          if (subject !== "") subject = electAliasForm(subject, elected.subjects);
          if (predicate !== "") predicate = electAliasForm(predicate, elected.predicates);
          if (object !== "") object = electAliasForm(object, elected.objects);
        }
        const canonicalKey = hasStructured
          ? JSON.stringify(["spo", subject, predicate, object])
          : JSON.stringify(["raw", normalize(fact.content)]);
        out[member] = {
          id: fact.id,
          clusterIndex: clusterIdx,
          subject,
          predicate,
          object,
          canonicalKey,
          canonicalizationApplied: true,
        };
      } catch {
        // Single-fact fallback (T-MEM batch-failure path): keep raw forms.
        const subject = fact.subject ?? "";
        const predicate = fact.predicate ?? "";
        const object = fact.object ?? "";
        const hasStructured = subject !== "" || predicate !== "" || object !== "";
        out[member] = {
          id: fact.id,
          clusterIndex: clusterIdx,
          subject,
          predicate,
          object,
          canonicalKey: hasStructured
            ? JSON.stringify(["spo", subject, predicate, object])
            : JSON.stringify(["raw", fact.content]),
          canonicalizationApplied: false,
        };
      }
    }
    clusters[clusterIdx]!.anchors = {
      subjects: [...elected.subjects],
      predicates: [...elected.predicates],
      objects: [...elected.objects],
    };
  }

  return { clusters, facts: out };
}
