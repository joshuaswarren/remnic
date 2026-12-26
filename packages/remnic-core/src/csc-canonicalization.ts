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
 *      Λ = (S, P, O): per field, distinct normalized forms elect
 *      canonical strings in first-seen order, and a member's field
 *      rewrites to an elected form only as an unambiguous truncation
 *      of it — equal token counts, and each divergent token a 4+ letter
 *      prefix with a tail of at most two letters ("josh warren" ~
 *      "joshua warren", "live in" ~ "lives in"). Numbers, versions,
 *      currencies, short prefixes ("dan"/"dana"), long tails
 *      ("john"/"johnson"), extra tokens ("is"/"is not"), and negations
 *      never merge. A field a member lacks stays empty — a partial
 *      claim is not the same statement.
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
  /** Elected canonical forms per field, first-seen order; unambiguous abbreviation forms rewrite to their elected canonical and never register. */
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
  // Zero-norm first: identical zero vectors must still score
  // CSC_ZERO_NORM_SIMILARITY, never 1 — the singleton guarantee holds.
  if (maxA === 0 || maxB === 0) return CSC_ZERO_NORM_SIMILARITY;
  // Identical vectors score exactly 1: accumulation can round down to
  // 0.9999999999999998, which would wrongly reject the pair at
  // similarityThreshold 1.
  if (a.length === b.length) {
    let identical = true;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) { identical = false; break; }
    }
    if (identical) return 1;
  }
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

/** Fail-closed embedding checks shared by both entry points. */
function validateCscEmbeddings(embeddings: readonly (readonly number[])[]): void {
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
  if (!Number.isInteger(neighborCount) || neighborCount < 1) {
    throw new TypeError(`csc: neighborCount must be an integer >= 1, got ${neighborCount}`);
  }
  validateCscEmbeddings(embeddings);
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

/** A truncatable token is 4+ plain letters — "josh", "live". Not "dan", "aus", "v1", "$10". */
const CSC_TRUNCATABLE_TOKEN = /^[a-z]{4,}$/;
/** A divergent token's target must be letters-only — any digit makes it a value, not a word. */
const CSC_ALPHA_TOKEN = /^[a-z]+$/;
/** Negation tokens: "is" / "is not" and "can" / "cannot" are opposite claims, never aliases. */
const CSC_NEGATION_TOKENS = new Set([
  "not", "no", "never", "none", "nobody", "nothing", "nowhere", "neither", "nor", "without",
  "cannot", "cant", "can't", "wont", "won't", "dont", "don't", "doesnt", "doesn't",
  "didnt", "didn't", "isnt", "isn't", "wasnt", "wasn't", "werent", "weren't",
  "hasnt", "hasn't", "havent", "haven't", "hadnt", "hadn't",
  "wouldnt", "wouldn't", "shouldnt", "shouldn't", "couldnt", "couldn't", "mustnt", "mustn't",
]);

/**
 * `shorter` abbreviates `longer` only as a conservative truncation of the
 * SAME claim: identical token counts (an extra token is a qualifier —
 * "austin powers" is not "austin"), and every divergent token pair is a
 * 4+ letter alphabetic prefix with a tail of at most two letters ("josh"
 * ~ "joshua", "live" ~ "lives", "test" ~ "tests"). Digit-bearing tokens,
 * 3-letter prefixes ("dan"/"dana", "aus"/"austin"), longer tails
 * ("john"/"johnson", "mark"/"marketing"), and negations never merge, so
 * distinct slot values keep distinct canonical keys.
 */
function abbreviatesForm(shorter: string, longer: string): boolean {
  if (shorter === longer || shorter.length > longer.length) return false;
  const shortTokens = shorter.split(" ");
  const longTokens = longer.split(" ");
  if (shortTokens.length !== longTokens.length) return false;
  return shortTokens.every((token, i) => {
    const longToken = longTokens[i]!;
    if (token === longToken) return true;
    return (
      longToken.startsWith(token) &&
      CSC_TRUNCATABLE_TOKEN.test(token) &&
      CSC_ALPHA_TOKEN.test(longToken) &&
      longToken.length - token.length <= 2 &&
      !CSC_NEGATION_TOKENS.has(token) &&
      !CSC_NEGATION_TOKENS.has(longToken)
    );
  });
}

/**
 * Map each distinct normalized form to its cluster-elected canonical.
 * A shorter form merges onto a longer one only when that longer is the
 * UNIQUE form it abbreviates — an ambiguous truncation merges nothing,
 * so a short form shared by two distinct values absorbs neither.
 * Unions chain ("john" ~ "johns" ~ "johnson"), so a class is kept only
 * when every pair in it is a truncation of one another; a class that
 * joins forms the rule refuses directly ("john" / "johnson") is ambiguous
 * as a whole and merges nothing, whatever the input order.
 * The canonical of a merged class is its first-seen member.
 */
function buildCanonicalFieldMap(forms: readonly string[]): Map<string, string> {
  const parent = new Map<string, string>();
  for (const form of forms) parent.set(form, form);
  const find = (x: string): string => {
    let root = parent.get(x)!;
    while (parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  for (const shorter of forms) {
    const longers = forms.filter(
      (longer) => longer !== shorter && abbreviatesForm(shorter, longer),
    );
    if (longers.length === 1) {
      const rShort = find(shorter);
      const rLong = find(longers[0]!);
      if (rShort !== rLong) parent.set(rLong, rShort);
    }
  }
  const membersByRoot = new Map<string, string[]>();
  for (const form of forms) {
    const root = find(form);
    const members = membersByRoot.get(root);
    if (members) members.push(form);
    else membersByRoot.set(root, [form]);
  }
  const incoherentRoots = new Set<string>();
  for (const [root, members] of membersByRoot) {
    const coherent = members.every((a, i) =>
      members.every(
        (b, j) => j <= i || a === b || abbreviatesForm(a, b) || abbreviatesForm(b, a),
      ),
    );
    if (!coherent) incoherentRoots.add(root);
  }
  const canonicalByRoot = new Map<string, string>();
  const map = new Map<string, string>();
  for (const form of forms) {
    const root = find(form);
    if (incoherentRoots.has(root)) {
      map.set(form, form);
      continue;
    }
    let canonical = canonicalByRoot.get(root);
    if (canonical === undefined) {
      canonical = form;
      canonicalByRoot.set(root, canonical);
    }
    map.set(form, canonical);
  }
  return map;
}

/**
 * The single-fact fallback (T-MEM batch-failure path): keep raw forms when a
 * fact's normalizer fails — emitted once, whether the failure was cached in
 * the election pass or thrown live below.
 */
function rawFallbackFact(fact: CscFact, clusterIndex: number): CscCanonicalizedFact {
  const subject = fact.subject ?? "";
  const predicate = fact.predicate ?? "";
  const object = fact.object ?? "";
  const hasStructured = subject !== "" || predicate !== "" || object !== "";
  return {
    id: fact.id,
    clusterIndex,
    subject,
    predicate,
    object,
    canonicalKey: hasStructured
      ? JSON.stringify(["spo", subject, predicate, object])
      : JSON.stringify(["raw", fact.content]),
    canonicalizationApplied: false,
  };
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
  validateCscEmbeddings(embeddings);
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
  // cluster; per field, distinct normalized forms elect canonicals and a
  // member's field rewrites only onto an unambiguous abbreviation target —
  // the cluster never merges facts that differ in a real slot value.
  const out = new Array<CscCanonicalizedFact>(facts.length);
  for (const [clusterIdx, members] of components.entries()) {
    const historyFree = clusters[clusterIdx]!.historyFree;
    // Pass 1 (conditioned clusters only): collect each field's distinct
    // normalized forms, then elect canonicals — merges require an
    // UNAMBIGUOUS abbreviation so distinct values keep distinct keys.
    // A fact whose normalizer throws is skipped here and degrades below.
    let fieldMaps: {
      subjects: Map<string, string>;
      predicates: Map<string, string>;
      objects: Map<string, string>;
    } | null = null;
    // Per-member normalize outcomes from the election pass: `null` marks a
    // fact whose normalizer threw, so the output pass never re-calls a
    // normalizer that already failed (a repeat call could throw again — or
    // worse, succeed with a value the canonical election never saw).
    const normalizedFields = new Map<
      number,
      { subject: string; predicate: string; object: string } | null
    >();
    if (!historyFree) {
      const seen = {
        subjects: new Set<string>(),
        predicates: new Set<string>(),
        objects: new Set<string>(),
      };
      for (const member of members) {
        const fact = facts[member]!;
        try {
          const s = fact.subject === undefined ? "" : normalize(fact.subject);
          const p = fact.predicate === undefined ? "" : normalize(fact.predicate);
          const o = fact.object === undefined ? "" : normalize(fact.object);
          if (s !== "") seen.subjects.add(s);
          if (p !== "") seen.predicates.add(p);
          if (o !== "") seen.objects.add(o);
          normalizedFields.set(member, { subject: s, predicate: p, object: o });
        } catch {
          normalizedFields.set(member, null);
        }
      }
      fieldMaps = {
        subjects: buildCanonicalFieldMap([...seen.subjects]),
        predicates: buildCanonicalFieldMap([...seen.predicates]),
        objects: buildCanonicalFieldMap([...seen.objects]),
      };
      clusters[clusterIdx]!.anchors = {
        subjects: [...new Set(fieldMaps.subjects.values())],
        predicates: [...new Set(fieldMaps.predicates.values())],
        objects: [...new Set(fieldMaps.objects.values())],
      };
    }
    for (const member of members) {
      const fact = facts[member]!;
      const cached = normalizedFields.get(member);
      if (cached === null) {
        out[member] = rawFallbackFact(fact, clusterIdx);
        continue;
      }
      try {
        let subject = cached ? cached.subject : fact.subject === undefined ? "" : normalize(fact.subject);
        let predicate = cached ? cached.predicate : fact.predicate === undefined ? "" : normalize(fact.predicate);
        let object = cached ? cached.object : fact.object === undefined ? "" : normalize(fact.object);
        const hasStructured = subject !== "" || predicate !== "" || object !== "";
        if (fieldMaps !== null && hasStructured) {
          // Cluster-conditioned rewrite: a present field maps onto an
          // elected canonical only as an alias form; an absent field stays
          // absent — a partial claim is not the same statement.
          if (subject !== "") subject = fieldMaps.subjects.get(subject) ?? subject;
          if (predicate !== "") predicate = fieldMaps.predicates.get(predicate) ?? predicate;
          if (object !== "") object = fieldMaps.objects.get(object) ?? object;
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
        out[member] = rawFallbackFact(fact, clusterIdx);
      }
    }
  }

  return { clusters, facts: out };
}
