import assert from "node:assert/strict";
import test from "node:test";

import {
  canonicalizeFactsCsc,
  computeCscMutualKnnEdges,
  type CscFact,
} from "./csc-canonicalization.js";

function fact(id: string, fields: Partial<CscFact> = {}): CscFact {
  return { id, content: id, ...fields };
}

/** 2-D embedding at the given angle (degrees) from the x-axis. */
function vec(deg: number): number[] {
  const rad = (deg * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
}

test("mutual-kNN edge requires BOTH directions — one-way neighbor does not cluster", () => {
  // a and b are each other's nearest neighbor; c's nearest is b but b's is a.
  const edges = computeCscMutualKnnEdges([vec(0), vec(1), vec(89)], 1);
  assert.deepEqual(edges, [[0, 1]]);
});

test("mutual-kNN clips k to n-1", () => {
  const edges = computeCscMutualKnnEdges([vec(0), vec(0)], 99);
  assert.deepEqual(edges, [[0, 1]]);
});

test("theta gates edges — identical mutual neighbors split below the floor", () => {
  // cos(60deg) = 0.5
  const high = canonicalizeFactsCsc([fact("a"), fact("b")], [vec(0), vec(60)], {
    neighborCount: 1,
    similarityThreshold: 0.6,
  });
  assert.equal(high.clusters.length, 2);
  const low = canonicalizeFactsCsc([fact("a"), fact("b")], [vec(0), vec(60)], {
    neighborCount: 1,
    similarityThreshold: 0.4,
  });
  assert.equal(low.clusters.length, 1);
});

test("a zero-norm embedding can only land in a singleton cluster", () => {
  const result = canonicalizeFactsCsc(
    [fact("zero"), fact("real")],
    [[0, 0], vec(0)],
    { neighborCount: 1 },
  );
  assert.equal(result.clusters.length, 2);
  assert.equal(result.clusters.every((c) => c.factIds.length === 1), true);
  // Even at theta 0 a zero-norm pair must not join (scored below the
  // cosine range, not as similarity 0).
  const floored = canonicalizeFactsCsc(
    [fact("zero"), fact("real")],
    [[0, 0], vec(0)],
    { neighborCount: 1, similarityThreshold: 0 },
  );
  assert.equal(floored.clusters.length, 2);
  // Two identical zero-norm embeddings score CSC_ZERO_NORM_SIMILARITY,
  // not 1 — the identical-vector fast path never bypasses the guard.
  const bothZero = canonicalizeFactsCsc(
    [fact("zeroA"), fact("zeroB")],
    [[0, 0], [0, 0]],
    { neighborCount: 1, similarityThreshold: 0 },
  );
  assert.equal(bothZero.clusters.length, 2);
});

test("cosine similarity survives huge and tiny magnitudes", () => {
  // 1e200^2 overflows to Infinity — scaled accumulation must still see
  // two identical vectors as similar.
  const huge = canonicalizeFactsCsc(
    [fact("a"), fact("b")],
    [[1e200, 0], [1e200, 0]],
    { neighborCount: 1 },
  );
  assert.equal(huge.clusters.length, 1, "identical huge embeddings must cluster");
  // 1e-200^2 underflows to 0 — must not read as a zero-norm vector.
  const tiny = canonicalizeFactsCsc(
    [fact("a"), fact("b")],
    [[1e-200, 0], [1e-200, 0]],
    { neighborCount: 1 },
  );
  assert.equal(tiny.clusters.length, 1, "identical tiny embeddings must cluster");
});

test("cluster-conditioned canonicalization merges surface variants onto one anchor", () => {
  const facts = [
    fact("f1", { subject: "Joshua Warren", predicate: "works on", object: "Remnic" }),
    fact("f2", { subject: "joshua   warren", predicate: "WORKS ON", object: "remnic" }),
    fact("f3", { subject: "Josh Warren", predicate: "works on", object: "remnic" }),
  ];
  const embeddings = [vec(0), vec(0.5), vec(1)];
  const result = canonicalizeFactsCsc(facts, embeddings, {
    neighborCount: 2,
    similarityThreshold: 0.9,
  });
  assert.equal(result.clusters.length, 1);
  const cluster = result.clusters[0]!;
  assert.equal(cluster.historyFree, false);
  // f1 elects each field's canonical form; "josh warren" is a tokenwise
  // abbreviation of "joshua warren", so it aliases onto the elected form
  // and never registers separately.
  assert.deepEqual(cluster.anchors.subjects, ["joshua warren"]);
  const [c1, c2, c3] = result.facts;
  assert.equal(c1!.subject, "joshua warren");
  assert.equal(c2!.subject, "joshua warren", "variant must rewrite to the cluster anchor");
  assert.equal(c3!.subject, "joshua warren", "a differently spelled subject maps onto the elected form");
  assert.equal(c1!.canonicalKey, c2!.canonicalKey);
  assert.equal(c1!.canonicalKey, c3!.canonicalKey, "cluster members collapse onto one canonical key");
});

test("history changes the output — clustered and history-free runs differ", () => {
  const factFields = { subject: "Josh Warren", predicate: "works on", object: "remnic" };
  const clustered = canonicalizeFactsCsc(
    [
      fact("anchor", { subject: "Joshua Warren", predicate: "works on", object: "Remnic" }),
      fact("variant", factFields),
    ],
    [vec(0), vec(0.5)],
    { neighborCount: 2, similarityThreshold: 0.9 },
  );
  const historyFree = canonicalizeFactsCsc([fact("solo", factFields)], [vec(0)], { neighborCount: 1 });
  assert.equal(historyFree.facts[0]!.subject, "josh warren");
  assert.equal(clustered.facts[1]!.subject, "joshua warren", "clustering must rewrite the surface form");
  assert.notEqual(clustered.facts[1]!.canonicalKey, historyFree.facts[0]!.canonicalKey);
  assert.equal(clustered.facts[0]!.canonicalKey, clustered.facts[1]!.canonicalKey);
});

test("distinct slot values in one cluster keep distinct canonical keys", () => {
  const facts = [
    fact("austin", { subject: "alice", predicate: "lives in", object: "austin" }),
    fact("dallas", { subject: "alice", predicate: "lives in", object: "dallas" }),
    fact("austinAlias", { subject: "alice", predicate: "lives in", object: "aus" }),
  ];
  const embeddings = [vec(0), vec(0.5), vec(1)];
  const result = canonicalizeFactsCsc(facts, embeddings, {
    neighborCount: 2,
    similarityThreshold: 0.9,
  });
  assert.equal(result.clusters.length, 1);
  const [a, d, aa] = result.facts;
  assert.equal(a!.object, "austin");
  assert.equal(d!.object, "dallas", "a distinct value must never collapse onto the elected form");
  // "aus" is a 3-letter prefix — below the truncation floor, it stays its own value.
  assert.equal(aa!.object, "aus");
  assert.notEqual(a!.canonicalKey, d!.canonicalKey);
  assert.notEqual(a!.canonicalKey, aa!.canonicalKey);
  assert.deepEqual(result.clusters[0]!.anchors.objects, ["austin", "dallas", "aus"]);
});

test("lookalike values never merge: negations, numerics, currency, versions, names", () => {
  const cases: Array<["subject" | "predicate" | "object", string, string]> = [
    ["predicate", "is", "is not"], // a negation is the opposite claim
    ["predicate", "can", "cannot"],
    ["predicate", "does", "does not"],
    ["object", "$10", "$100"],
    ["object", "1.5", "1.55"],
    ["object", "v1", "v10"],
    ["object", "10", "100"],
    ["object", "2026", "2026-12-25"],
    ["subject", "dan", "dana"],
    ["subject", "ann", "anna"],
    ["subject", "john", "johnson"],
    ["object", "austin", "austin powers"], // an extra token is a qualifier, not an alias
  ];
  for (const [field, a, b] of cases) {
    const fa = fact("a", { subject: "alice", predicate: "rel", object: "x" });
    const fb = fact("b", { subject: "alice", predicate: "rel", object: "x" });
    fa[field] = a;
    fb[field] = b;
    const result = canonicalizeFactsCsc([fa, fb], [vec(0), vec(0.5)], {
      neighborCount: 1,
      similarityThreshold: 0.9,
    });
    assert.equal(result.clusters.length, 1, `${a}/${b} must co-cluster for the test to mean anything`);
    assert.equal(result.facts[0]![field], a, `${a} kept its own ${field}`);
    assert.equal(result.facts[1]![field], b, `${b} kept its own ${field}`);
    assert.notEqual(
      result.facts[0]!.canonicalKey,
      result.facts[1]!.canonicalKey,
      `${a} and ${b} share a canonical key`,
    );
  }
});

test("numeric prefixes never merge: '10' and '100' keep distinct keys", () => {
  const result = canonicalizeFactsCsc(
    [
      fact("ten", { subject: "alice", predicate: "picked", object: "10" }),
      fact("hundred", { subject: "alice", predicate: "picked", object: "100" }),
    ],
    [vec(0), vec(0.5)],
    { neighborCount: 1, similarityThreshold: 0.9 },
  );
  assert.equal(result.clusters.length, 1);
  const [ten, hundred] = result.facts;
  assert.equal(ten!.object, "10");
  assert.equal(hundred!.object, "100");
  assert.notEqual(ten!.canonicalKey, hundred!.canonicalKey);
});

test("an ambiguous abbreviation merges nothing", () => {
  const result = canonicalizeFactsCsc(
    [
      // "josh" clears the four-letter floor and is a valid truncation of both
      // longer forms, so only the uniqueness rule keeps the three apart.
      fact("josh", { subject: "alice", predicate: "works with", object: "josh" }),
      fact("joshua", { subject: "alice", predicate: "works with", object: "joshua" }),
      fact("joshie", { subject: "alice", predicate: "works with", object: "joshie" }),
    ],
    [vec(0), vec(0.4), vec(0.8)],
    { neighborCount: 2, similarityThreshold: 0.9 },
  );
  assert.equal(result.clusters.length, 1);
  const keys = result.facts.map((f) => f.canonicalKey);
  assert.equal(new Set(keys).size, 3, "josh could mean joshua or joshie — no merge");
  assert.equal(result.facts[0]!.object, "josh");
  assert.equal(result.facts[1]!.object, "joshua");
  assert.equal(result.facts[2]!.object, "joshie");
});

test("a chain of truncations never joins forms the rule refuses directly", () => {
  // "john" ~ "johns" and "johns" ~ "johnson" are each a valid truncation, but
  // "john" / "johnson" is not: the class is ambiguous as a whole and merges
  // nothing, in either input order.
  for (const order of [
    ["john", "johns", "johnson"],
    ["johnson", "johns", "john"],
  ]) {
    const label = order.join("/");
    const result = canonicalizeFactsCsc(
      order.map((subject) => fact(subject, { subject, predicate: "lives in", object: "austin" })),
      [vec(0), vec(0.4), vec(0.8)],
      { neighborCount: 2, similarityThreshold: 0.9 },
    );
    assert.equal(result.clusters.length, 1, `${label} must co-cluster for the test to mean anything`);
    const keys = result.facts.map((f) => f.canonicalKey);
    assert.notEqual(
      keys[order.indexOf("john")],
      keys[order.indexOf("johnson")],
      `john and johnson share a canonical key in order ${label}`,
    );
    assert.deepEqual(
      result.facts.map((f) => f.subject),
      order,
      `each form keeps its own spelling in order ${label}`,
    );
  }
});

test("a partial claim never gains fields it does not state", () => {
  const result = canonicalizeFactsCsc(
    [
      fact("subjectOnly", { subject: "Josh" }),
      fact("full", { subject: "Joshua", predicate: "lives in", object: "austin" }),
    ],
    [vec(0), vec(0.5)],
    { neighborCount: 2, similarityThreshold: 0.9 },
  );
  const [partial, full] = result.facts;
  assert.equal(partial!.subject, "josh");
  assert.equal(partial!.predicate, "");
  assert.equal(partial!.object, "");
  assert.equal(full!.subject, "josh", "later forms rewrite onto the first-elected canonical");
  assert.notEqual(partial!.canonicalKey, full!.canonicalKey);
});

test("small clusters canonicalize history-free — each fact keeps its own forms", () => {
  const result = canonicalizeFactsCsc(
    [fact("solo", { subject: "Joshua   Warren" })],
    [vec(0)],
    { neighborCount: 1 },
  );
  const cluster = result.clusters[0]!;
  assert.equal(cluster.historyFree, true);
  assert.deepEqual(cluster.anchors.subjects, [], "history-free clusters never populate Λ");
  assert.equal(result.facts[0]!.subject, "joshua warren");
});

test("a fact with no structured fields canonicalizes on normalized content", () => {
  const result = canonicalizeFactsCsc(
    [fact("free", { content: "  Remember   THE Milk " })],
    [vec(0)],
  );
  assert.equal(result.facts[0]!.canonicalKey, JSON.stringify(["raw", "remember the milk"]));
});

test("a throwing normalizer triggers the single-fact fallback", () => {
  const result = canonicalizeFactsCsc(
    [fact("boom", { subject: "x" }), fact("fine", { subject: "y" })],
    [vec(0), vec(80)],
    {
      neighborCount: 1,
      similarityThreshold: 0,
      normalizer: (s) => {
        if (s === "x") throw new Error("normalize failed");
        return s;
      },
    },
  );
  // Both facts land in one cluster (theta 0 admits the orthogonal pair);
  // the failing fact keeps raw fields, the healthy one canonicalizes.
  assert.equal(result.facts[0]!.canonicalizationApplied, false);
  assert.equal(result.facts[0]!.subject, "x");
  assert.equal(result.facts[1]!.canonicalizationApplied, true);
});

test("a transient normalizer failure stays a raw fallback without re-normalizing the fact", () => {
  let calls = 0;
  const result = canonicalizeFactsCsc(
    [fact("first", { subject: "X" }), fact("second", { subject: "X" })],
    [vec(0), vec(0)],
    {
      neighborCount: 1,
      normalizer: (value) => {
        calls += 1;
        if (calls === 1) throw new Error("normalize failed");
        return value.toLowerCase();
      },
    },
  );
  assert.equal(result.clusters.length, 1);
  assert.deepEqual(result.facts.map(({ subject, canonicalizationApplied }) =>
    [subject, canonicalizationApplied]), [["X", false], ["x", true]]);
  assert.notEqual(result.facts[0]?.canonicalKey, result.facts[1]?.canonicalKey);
  assert.equal(calls, 2);
});

test("canonicalization is deterministic — identical inputs give identical output", () => {
  const facts = [
    fact("a", { subject: "X" }),
    fact("b", { subject: "x" }),
    fact("c", { subject: "Y" }),
  ];
  const embeddings = [vec(0), vec(0.5), vec(1)];
  const opts = { neighborCount: 2, similarityThreshold: 0.9 };
  assert.deepEqual(canonicalizeFactsCsc(facts, embeddings, opts), canonicalizeFactsCsc(facts, embeddings, opts));
});

test("output preserves input fact order", () => {
  const facts = [fact("third"), fact("first"), fact("second")];
  const result = canonicalizeFactsCsc(facts, [vec(0), vec(1), vec(2)], { neighborCount: 2 });
  assert.deepEqual(result.facts.map((f) => f.id), ["third", "first", "second"]);
});

test("invalid inputs refuse before any canonicalization", () => {
  const one = [fact("a")];
  const emb = [vec(0)];
  assert.throws(() => canonicalizeFactsCsc(one, emb, { neighborCount: 0 }), TypeError);
  assert.throws(() => canonicalizeFactsCsc(one, emb, { neighborCount: 1.5 }), TypeError);
  assert.throws(() => canonicalizeFactsCsc(one, emb, { similarityThreshold: -0.1 }), TypeError);
  assert.throws(() => canonicalizeFactsCsc(one, emb, { similarityThreshold: 1.5 }), TypeError);
  assert.throws(() => canonicalizeFactsCsc(one, emb, { similarityThreshold: NaN }), TypeError);
  assert.throws(() => canonicalizeFactsCsc(one, emb, { minClusterSize: 0 }), TypeError);
  assert.throws(
    () => canonicalizeFactsCsc([fact("a"), fact("b")], [vec(0), [1, 0, 0]]),
    TypeError,
    "dimension mismatch",
  );
  assert.throws(() => canonicalizeFactsCsc(one, [[NaN, 0]]), TypeError, "non-finite component");
  assert.throws(() => canonicalizeFactsCsc(one, [[]]), TypeError, "empty embedding");
  assert.throws(() => canonicalizeFactsCsc(one, []), TypeError, "fact/embedding count mismatch");
  assert.throws(
    () => canonicalizeFactsCsc([{ id: "", content: "x" }], emb),
    TypeError,
    "empty id",
  );
});

test("an empty batch canonicalizes to an empty result", () => {
  assert.deepEqual(canonicalizeFactsCsc([], []), { clusters: [], facts: [] });
});

test("canonical key encoding is injective — separator bytes in a field cannot collide", () => {
  const a = fact("a", { subject: "xy", predicate: "z", object: "w" });
  const b = fact("b", { subject: "x", predicate: "yz", object: "w" });
  const result = canonicalizeFactsCsc([a, b], [vec(0), vec(90)], {
    neighborCount: 1,
    similarityThreshold: 0,
  });
  assert.notEqual(result.facts[0]!.canonicalKey, result.facts[1]!.canonicalKey);
  // A structured key can never collide with a content-only one either.
  const spo = fact("s", { subject: "a", predicate: "b", object: "c" });
  const raw = fact("r", { content: '["spo","a","b","c"]' });
  const mixed = canonicalizeFactsCsc([spo, raw], [vec(0), vec(90)], {
    neighborCount: 1,
    similarityThreshold: 0,
  });
  assert.notEqual(mixed.facts[0]!.canonicalKey, mixed.facts[1]!.canonicalKey);
});
