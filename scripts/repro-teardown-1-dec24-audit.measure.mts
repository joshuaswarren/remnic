// Teardown #1 measurement + honest-negative receipts. Invoked by
// scripts/repro-teardown-1-dec24-audit.sh; the contract it verifies is
// teardowns/2026-12-24-forensic-audit.md (its Method, Receipts, and required
// honest_negative_results sections).
//
// Runs under tsx, or under Node's built-in TypeScript support (>= 22.15) when
// the shell sets REMNIC_NATIVE_TS=1. In native mode a resolve hook below maps
// the repository's `.js` import specifiers onto the `.ts` sources, so the
// repository modules are imported dynamically — after the hook is in place.
// The governance pass and the candidate index import nothing beyond Node, so
// they run on a checkout with no install at all. The contradiction scan's
// module graph imports the repo's dependencies (zod first), so its tag-pass
// rows need an install and skip loudly without one.
//
// Fixed budget: the corpora are seeded and the scales are the audit's, so the
// ablation rows are work counts (the every-pair model count, candidate
// enumerations, output pairs) that reproduce bit-for-bit anywhere. Wall-clock
// is printed as informational context only and never gates
// (honest_negative_results #2).
//
// Usage: measure.mts <teardown-draft.md> <live-ledger.json|-> <audit-date>
// Exit status reflects verification failures only; skips and drift are receipts.

import { existsSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { MemoryFile } from "../packages/remnic-core/src/types.js";

// The shell probes for registerHooks (Node >= 22.15) before it chooses native
// mode, so it is present whenever REMNIC_NATIVE_TS is set. A namespace import
// keeps older Node (and the tsx path) loading this file: a missing named export
// would fail at link time, before any guard could run.
if (process.env.REMNIC_NATIVE_TS === "1") {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        // The repository imports its TypeScript sources through `.js`
        // specifiers (the tsc/tsx convention). Under Node's type stripping the
        // `.js` file does not exist; retry against the `.ts` sibling.
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        if (specifier.endsWith(".js") && code === "ERR_MODULE_NOT_FOUND") {
          return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
        }
        throw error;
      }
    },
  });
}

const receipt = (line: string): void => {
  console.log(`[receipt] ${line}`);
};
const fail = (line: string): never => {
  console.error(`[receipt] FAIL: ${line}`);
  process.exit(1);
};

const [draftPath, livePath, auditDate] = process.argv.slice(2);
if (!draftPath || !existsSync(draftPath)) fail(`teardown draft not found: ${String(draftPath)}`);
const draft = readFileSync(draftPath, "utf8");
// Prose with line wraps collapsed, so a cited figure that happens to wrap in
// the markdown still matches.
const draftProse = draft.replaceAll(/\s+/g, " ");

/** The script's receipts restate the draft's cited figures; a draft that no longer carries one is a verification failure. */
const cited = (literal: string): void => {
  if (!draftProse.includes(literal)) fail(`the draft no longer cites "${literal}" — update the repro script's receipts`);
};
/** The same check for one row of the draft's fixed-budget ablation table. */
const citedRow = (label: string, cells: readonly string[]): void => cited(`| ${label} | ${cells.join(" | ")} |`);

// ── Repository code under measurement: the shipped #4044 passes ─────────────

interface CandidateIndex {
  before(index: number): Iterable<number>;
  after(index: number): number[];
}
type GovernanceModule = typeof import("../packages/remnic-core/src/maintenance/semantic-duplicate-candidates.js");
type IndexModule = typeof import("../packages/remnic-core/src/utils/jaccard-candidate-index.js");
type ScanModule = typeof import("../packages/remnic-core/src/contradiction/contradiction-scan.js");

let governance: GovernanceModule;
let buildJaccardCandidateIndex: IndexModule["buildJaccardCandidateIndex"];
try {
  governance = await import("../packages/remnic-core/src/maintenance/semantic-duplicate-candidates.js");
  ({ buildJaccardCandidateIndex } = await import("../packages/remnic-core/src/utils/jaccard-candidate-index.js"));
} catch (error) {
  fail(
    `the governance pass and the candidate index failed to load (${error instanceof Error ? error.message : String(error)})` +
      " — neither imports anything beyond Node, so the #4044 fix shape may have moved; update teardown #1 receipts",
  );
}
const { findSemanticDuplicatePairs, normalizeContent, compareCanonicalPreference } = governance;

// The scan's module graph reaches the repo's dependencies, so on a checkout
// without an install it does not load. That is a skip with a receipt, not a
// verification failure: the governance rows, the worst case and the ledger
// receipts stand without it.
let generatePairs: ScanModule["generatePairs"] | null = null;
let scanSkip = "";
// The loader's messages carry the checkout's absolute path; receipts stay
// machine-independent. fileURLToPath, not URL.pathname: the pathname is
// percent-encoded, so a checkout under a path with a space would survive.
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const loaderMessage = (error: Error): string => error.message.split("\n")[0].replaceAll(repoRoot, "");
try {
  ({ generatePairs } = await import("../packages/remnic-core/src/contradiction/contradiction-scan.js"));
  // A missing named export does not throw here; it would skip with an empty
  // receipt and exit 0. A moved export is a moved fix shape, so it fails.
  if (!generatePairs) {
    fail("contradiction-scan.ts no longer exports generatePairs — the #4044 tag-pass shape moved; update teardown #1 receipts");
  }
} catch (error) {
  const failure = error instanceof Error ? error : new Error(String(error));
  const message = loaderMessage(failure);
  const code = "code" in failure ? failure.code : undefined;
  // Only a missing external package is a skip: a checkout without an install.
  // A missing relative module, a syntax error or anything else means the
  // scan's shape moved under the script, and that is a verification failure.
  if (code !== "ERR_MODULE_NOT_FOUND" || !message.includes("Cannot find package ")) {
    fail(`the contradiction scan failed to load (${message}) — the #4044 tag-pass shape may have moved; update teardown #1 receipts`);
  }
  // Only an install restores these rows: an external tsx changes the runner,
  // not package resolution, so the seam is deliberately not named here.
  scanSkip =
    `SKIP contradiction tag pass: generatePairs did not load (${message});` +
    " its module graph imports the repo's dependencies — install them (pnpm install) and the tag-pass rows return";
}

// ── Corpora (synthetic, seeded — honest_negative_results #3) ────────────────

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const CATEGORIES = ["facts", "decisions", "preferences", "procedures"] as const;

interface AuditMemory {
  path: string;
  content: string;
  frontmatter: {
    id: string;
    category: string;
    confidence: number;
    created: string;
    tags?: string[];
    entityRef?: string;
  };
}

interface CorpusRecipe {
  name: string;
  /** Size of the word vocabulary the distinct bodies draw from. */
  vocabulary: (n: number) => number;
  /**
   * Each near-copy (every 12th memory) repeats the memory this many places
   * earlier. 12 chains: memory 24 copies memory 12, which copies memory 0, so
   * every multiple of 12 becomes a look-alike of every other. 11 does not.
   */
  copyOffset: number;
  /** Whether look-alike density stays constant as the store grows, which is the premise the growth gate assumes. */
  densityConstant: boolean;
}
// The audit-shaped corpus: mostly-distinct bodies, every 12th memory a
// near-copy of an earlier one (same category, overlapping tokens, not an exact
// copy). Two shapes, because the vocabulary and the copy rule each decide
// whether the candidate index's work is linear in the store or quadratic:
// `sparse` scales the vocabulary with the store and copies from a memory that
// is not itself a copy, so look-alike density is constant — the premise of
// #4044's "work grows with the number of look-alikes rather than with the
// square of the store". `dense` is the first generator, byte for byte (a fixed
// 9,000-word vocabulary and chained copies): its look-alikes grow with the
// store, so its enumeration stays quadratic-shaped after the fix. Reported as
// the negative it is; never gated on growth.
const SPARSE = "sparse";
const DENSE = "dense (first generator: fixed vocabulary, chained copies)";
const CORPUS_RECIPES: CorpusRecipe[] = [
  { name: SPARSE, vocabulary: (n) => (9000 * n) / 2000, copyOffset: 11, densityConstant: true },
  { name: DENSE, vocabulary: () => 9000, copyOffset: 12, densityConstant: false },
];

function makeAuditCorpus(n: number, recipe: CorpusRecipe): AuditMemory[] {
  const vocabulary = recipe.vocabulary(n);
  const rand = lcg(20261224);
  const memories: AuditMemory[] = [];
  for (let i = 0; i < n; i += 1) {
    const isDuplicate = i >= 12 && i % 12 === 0;
    let content: string;
    let category: string;
    if (isDuplicate) {
      const src = memories[i - recipe.copyOffset];
      category = src.frontmatter.category;
      content = `${src.content} followup note ${i % 97}`;
    } else {
      const words: string[] = [];
      for (let w = 0; w < 40; w += 1) words.push(`w${Math.floor(rand() * vocabulary)}`);
      content = `Synthetic memory body ${i}. ${words.join(" ")}`;
      category = CATEGORIES[i % CATEGORIES.length];
    }
    memories.push({
      path: `/memories/mem-${i}.md`,
      content,
      frontmatter: {
        id: `mem-${i}`,
        category,
        confidence: 0.5 + (i % 50) / 100,
        created: `2026-01-${String(28 - (i % 28)).padStart(2, "0")}`,
      },
    });
  }
  return memories;
}

// honest_negative_results #1's worst case, as written: same-category memories
// with identical content (eight distinct tokens, all past the six-token floor),
// compatible (absent) entity references and distinct ids. Every memory is a
// look-alike of every earlier one, and every pair is an exact copy.
const LOOKALIKE_CONTENT = "alpha bravo charlie delta echo foxtrot golf hotel";
function makeLookalikeCorpus(n: number): AuditMemory[] {
  return Array.from({ length: n }, (_, i): AuditMemory => ({
    path: `/memories/mem-${i}.md`,
    content: LOOKALIKE_CONTENT,
    frontmatter: { id: `mem-${i}`, category: "facts", confidence: 0.5, created: "2026-01-01" },
  }));
}

// The scan's "sparse tags" shape: one tag per memory from a vocabulary that
// scales with the store, so random tag collisions stay sparse at every scale;
// every 12th memory repeats an earlier memory's tags (from a memory that is
// not itself a copy, so the copies do not chain into one clique); a thin slice
// carries entity refs so the entity strategy and the same-entity skip are
// exercised.
function makeTagCorpus(n: number): AuditMemory[] {
  const rand = lcg(20261224);
  const vocabulary = Math.max(8, n);
  const memories: AuditMemory[] = [];
  for (let i = 0; i < n; i += 1) {
    let tags: string[];
    if (i >= 12 && i % 12 === 0) {
      tags = [...(memories[i - 11].frontmatter.tags ?? [])];
    } else {
      tags = [`topic-${Math.floor(rand() * vocabulary)}`];
      if (rand() < 0.05) tags.push(`topic-${Math.floor(rand() * vocabulary)}`);
    }
    const entityRef = rand() < 0.01 ? `entity-${Math.floor(rand() * 8)}` : undefined;
    memories.push({
      path: `/memories/mem-${i}.md`,
      content: `Synthetic memory body ${i}.`,
      frontmatter: {
        id: `mem-${i}`,
        category: CATEGORIES[i % CATEGORIES.length],
        confidence: 0.5 + (i % 50) / 100,
        created: `2026-01-${String(28 - (i % 28)).padStart(2, "0")}`,
        tags,
        entityRef,
      },
    });
  }
  return memories;
}

// SAFETY: measurement-only — both passes read only id, category, confidence, created, entityRef and tags, all of which every AuditMemory carries.
const asMemories = (memories: AuditMemory[]): MemoryFile[] => memories as never;

// ── The removed #4042 shape: every-pair references ──────────────────────────
// Same shape as the references kept in semantic-duplicate-candidates.test.ts
// and contradiction-scan-topic-pairs.test.ts. They exist for output identity:
// the pre-fix work is reported as the model count n(n-1)/2, the draft's
// isolated-loop figure, because the old loops also stopped comparing a memory
// once it was claimed (so they walked slightly fewer than the universe).

function tokenizeAudit(content: string): Set<string> {
  return new Set(
    normalizeContent(content)
      .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
      .split(" ")
      .filter((token) => token.length >= 4),
  );
}

function everyPairGovernance(active: AuditMemory[]): Array<[string, string]> {
  const ordered = [...active].sort(compareCanonicalPreference);
  const tokensById = new Map<string, Set<string>>();
  const normalizedById = new Map<string, string>();
  for (const memory of ordered) {
    tokensById.set(memory.frontmatter.id, tokenizeAudit(memory.content));
    normalizedById.set(memory.frontmatter.id, normalizeContent(memory.content));
  }
  const claimed = new Set<string>();
  const pairs: Array<[string, string]> = [];
  for (let candidateIndex = 1; candidateIndex < ordered.length; candidateIndex += 1) {
    const candidate = ordered[candidateIndex];
    if (claimed.has(candidate.frontmatter.id)) continue;
    const candidateTokens = tokensById.get(candidate.frontmatter.id) ?? new Set<string>();
    if (candidateTokens.size < 6) continue;
    for (let canonicalIndex = 0; canonicalIndex < candidateIndex; canonicalIndex += 1) {
      const canonical = ordered[canonicalIndex];
      if (canonical.frontmatter.category !== candidate.frontmatter.category) continue;
      const canonicalRef = canonical.frontmatter.entityRef?.trim();
      const candidateRef = candidate.frontmatter.entityRef?.trim();
      if (canonicalRef && candidateRef && canonicalRef !== candidateRef) continue;
      if (normalizedById.get(canonical.frontmatter.id) === normalizedById.get(candidate.frontmatter.id)) continue;
      const canonicalTokens = tokensById.get(canonical.frontmatter.id) ?? new Set<string>();
      if (canonicalTokens.size < 6) continue;
      const shorter = Math.min(candidateTokens.size, canonicalTokens.size);
      const longer = Math.max(candidateTokens.size, canonicalTokens.size);
      if (shorter / longer < 0.6) continue;
      let shared = 0;
      for (const token of candidateTokens) if (canonicalTokens.has(token)) shared += 1;
      if (shared / (candidateTokens.size + canonicalTokens.size - shared) < 0.66) continue;
      pairs.push([candidate.frontmatter.id, canonical.frontmatter.id]);
      claimed.add(candidate.frontmatter.id);
      break;
    }
  }
  return pairs;
}

// "Every pair, in id order, the way the scan walked them before it indexed
// tags" — the reference kept in contradiction-scan-topic-pairs.test.ts.
function everyPairScan(corpus: AuditMemory[], floor: number, maxPairs: number): string[] {
  const ordered = [...corpus].sort((left, right) => left.frontmatter.id.localeCompare(right.frontmatter.id));
  const lowered = ordered.map((entry) => new Set((entry.frontmatter.tags ?? []).map((tag) => tag.toLowerCase())));
  const expected: string[] = [];
  const entities = [...new Set(ordered.flatMap((entry) => entry.frontmatter.entityRef?.trim() ?? []))].sort();
  for (const entity of entities) {
    const group = ordered.filter((entry) => entry.frontmatter.entityRef?.trim() === entity);
    for (let low = 0; low < group.length; low += 1) {
      for (let high = low + 1; high < group.length; high += 1) {
        if (expected.length < maxPairs) expected.push(`${group[low].frontmatter.id}|${group[high].frontmatter.id}`);
      }
    }
  }
  for (let low = 0; low < ordered.length; low += 1) {
    const refLow = ordered[low].frontmatter.entityRef;
    const tagsLow = lowered[low];
    for (let high = low + 1; high < ordered.length; high += 1) {
      if (refLow && refLow === ordered[high].frontmatter.entityRef) continue;
      const tagsHigh = lowered[high];
      let shared = 0;
      for (const tag of tagsLow) if (tagsHigh.has(tag)) shared += 1;
      const union = tagsLow.size + tagsHigh.size - shared;
      if ((union === 0 ? 0 : shared / union) < floor) continue;
      if (expected.length < maxPairs) expected.push(`${ordered[low].frontmatter.id}|${ordered[high].frontmatter.id}`);
    }
  }
  return expected.sort();
}

// ── Ablation helpers ─────────────────────────────────────────────────────────

function fmt(n: number): string {
  const digits = String(n);
  let out = "";
  for (let i = 0; i < digits.length; i += 1) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ",";
    out += digits[i];
  }
  return out;
}
const inMillions = (n: number): string => (n / 1_000_000).toFixed(1);
const pairUniverse = (n: number): number => (n * (n - 1)) / 2;

/** Pairs the #4044 candidate index enumerates for the governance pass, in the pass's own order and partitioning. */
function countGovernanceCandidates(active: AuditMemory[], partitionedByCategory: boolean): number {
  const ordered = [...active].sort(compareCanonicalPreference);
  const tokens = ordered.map((memory) => {
    const set = tokenizeAudit(memory.content);
    return set.size >= 6 ? set : null;
  });
  const index: CandidateIndex = buildJaccardCandidateIndex(
    tokens,
    0.66,
    partitionedByCategory ? { partitionOf: (at) => ordered[at].frontmatter.category } : {},
  );
  let count = 0;
  for (let at = 1; at < tokens.length; at += 1) {
    const peers = index.before(at)[Symbol.iterator]();
    while (!peers.next().done) count += 1;
  }
  return count;
}

// ── Governance near-duplicate pass: the audit's cells ───────────────────────

receipt(
  "ablation table (fixed budget: seeded synthetic corpora at the audit's scales; work counts, not wall-clock)." +
    " Columns: every-pair pairs = n(n-1)/2, the #4042 shape (model count); indexed = pairs the #4044 candidate index enumerates" +
    " on the same corpus; output = shipped pass against the every-pair reference",
);

const AUDIT_SCALES = [2000, 5000, 10000] as const;
const REFERENCE_SCALE = 2000; // the one audit scale where the every-pair reference also runs
const EVERY_PAIR_GROWTH = pairUniverse(10000) / pairUniverse(2000); // ~25x: quadratic by construction

const governanceIndexed = new Map<string, Map<number, number>>();
const governanceMs = new Map<string, Map<number, number>>();
const governanceGrowth = new Map<string, number>();

for (const recipe of CORPUS_RECIPES) {
  const indexed = new Map<number, number>();
  const timings = new Map<number, number>();
  for (const n of AUDIT_SCALES) {
    const corpus = makeAuditCorpus(n, recipe);
    const universe = pairUniverse(n);
    // The naive loop costs a few microseconds per same-category pair — tens
    // of seconds at 10,000 — so the reference runs at REFERENCE_SCALE only
    // (the repo's own differential tests stop at 260 memories); the larger
    // rows carry the model count and the shipped pass alone.
    const reference = n === REFERENCE_SCALE ? everyPairGovernance(corpus) : null;
    const partitioned = countGovernanceCandidates(corpus, true);
    const unpartitioned = countGovernanceCandidates(corpus, false);
    const started = performance.now();
    const shipped = findSemanticDuplicatePairs(asMemories(corpus));
    timings.set(n, performance.now() - started);
    const shippedIds = shipped.map(
      (pair): [string, string] => [pair.candidate.frontmatter.id, pair.canonical.frontmatter.id],
    );
    if (shipped.length < n / 24) {
      fail(`SHAPE FAIL: expected ~${Math.floor(n / 12)} near-duplicate pairs at n=${n}, got ${shipped.length}`);
    }
    if (reference && JSON.stringify(shippedIds) !== JSON.stringify(reference)) {
      fail(
        `output identity broke at n=${n}: the every-pair reference returned ${reference.length} pairs and the indexed pass ${shipped.length}` +
          " (or a different order) — the #4044 contract changed; update teardown #1 receipts",
      );
    }
    indexed.set(n, partitioned);
    receipt(
      `ablation | governance near-duplicates | ${recipe.name} | n=${fmt(n)} | every-pair pairs ${fmt(universe)} (model)` +
        ` | indexed ${fmt(partitioned)} (category-partitioned) / ${fmt(unpartitioned)} (unpartitioned)` +
        ` | reduction ${(universe / Math.max(partitioned, 1)).toFixed(0)}x | pairs ${shipped.length}, ` +
        (reference ? "every-pair reference identical" : "every-pair reference checked at 2,000 only"),
    );
    receipt(
      `timing (informational, one run per cell) | governance near-duplicates | ${recipe.name} | n=${fmt(n)} | ${timings.get(n)?.toFixed(1)} ms` +
        ` | pairs=${shipped.length}`,
    );
  }
  const growth2k = indexed.get(2000) ?? 0;
  const growth = growth2k > 0 ? (indexed.get(10000) ?? 0) / growth2k : 0;
  governanceIndexed.set(recipe.name, indexed);
  governanceMs.set(recipe.name, timings);
  governanceGrowth.set(recipe.name, growth);
  if (recipe.densityConstant) {
    if (growth >= 15) {
      fail(
        `SHAPE FAIL: indexed growth 10000/2000 = ${growth.toFixed(2)}x on the ${recipe.name} corpus looks quadratic` +
          ` (>= 15; pure pair scans grow ~${EVERY_PAIR_GROWTH.toFixed(0)}x, post-fix is near-linear ~5x)`,
      );
    }
    receipt(
      `ablation shape | governance, ${recipe.name}: indexed growth 10000/2000 = ${growth.toFixed(2)}x against every-pair ${EVERY_PAIR_GROWTH.toFixed(2)}x (gate < 15x) — post-fix shape OK`,
    );
  } else {
    receipt(
      `ablation shape | governance, ${recipe.name}: indexed growth 10000/2000 = ${growth.toFixed(2)}x — quadratic-shaped:` +
        " a fixed vocabulary makes look-alikes denser as the store grows and the chained copies form one growing clique;" +
        " reported, not gated (honest_negative_results #1)",
    );
  }
}
const indexedAt = (corpus: string, n: number): number => governanceIndexed.get(corpus)?.get(n) ?? 0;
const sparseGrowth = governanceGrowth.get(SPARSE) ?? 0;
const denseGrowth = governanceGrowth.get(DENSE) ?? 0;
const trailOf = (corpus: string): string =>
  `${fmt(indexedAt(corpus, 2000))} → ${fmt(indexedAt(corpus, 5000))} → ${fmt(indexedAt(corpus, 10000))}`;
const denseTrail = trailOf(DENSE);
const sparseTrail = trailOf(SPARSE);
const universe10k = pairUniverse(10000);
const denseShare = ((indexedAt(DENSE, 10000) / universe10k) * 100).toFixed(1);

// ── honest_negative_results #1's worst case, counted on repository code ─────

const worstCase: Array<{ n: number; universe: number; indexed: number }> = [];
for (const n of [2000, 10000]) {
  const universe = pairUniverse(n);
  const indexed = countGovernanceCandidates(makeLookalikeCorpus(n), true);
  if (indexed !== universe) {
    fail(
      `look-alike worst case: the candidate index listed ${fmt(indexed)} of ${fmt(universe)} pairs at n=${fmt(n)}` +
        " — the corpus no longer makes every memory a look-alike of every earlier one; update honest_negative_results #1",
    );
  }
  worstCase.push({ n, universe, indexed });
  if (n === 2000) {
    // Zero pairs by construction: identical content belongs to the
    // exact-duplicate rule. Checked with the shipped pass at the cheap scale;
    // the 10,000 row stays a count, and no timing is claimed for either.
    const pairs = findSemanticDuplicatePairs(asMemories(makeLookalikeCorpus(n)));
    if (pairs.length !== 0) fail(`look-alike worst case: expected 0 pairs (exact copies), got ${pairs.length}`);
  }
  receipt(
    `ablation | governance near-duplicates | look-alike worst case | n=${fmt(n)} | every-pair pairs ${fmt(universe)} (model)` +
      ` | indexed ${fmt(indexed)} | reduction 1.00x | pairs 0 (checked at 2,000), exact copies left to the exact-duplicate rule`,
  );
}
const [worst2k, worst10k] = worstCase;
citedRow("Governance near-duplicates | look-alike worst case", [
  fmt(worst2k.indexed),
  "not run",
  fmt(worst10k.indexed),
  `${(worst10k.indexed / worst2k.indexed).toFixed(2)}x`,
]);
citedRow("Every pair (model) | any", [...AUDIT_SCALES.map((n) => fmt(pairUniverse(n))), `${EVERY_PAIR_GROWTH.toFixed(2)}x`]);
cited(`~${inMillions(worst2k.universe)}M pairs at 2,000 memories`);
cited(`~${inMillions(worst10k.universe)}M at 10,000`);
receipt(
  `worst-case model counts match honest_negative_results #1: ${fmt(worst2k.universe)} (~${inMillions(worst2k.universe)}M) at 2,000` +
    ` and ${fmt(worst10k.universe)} (~${inMillions(worst10k.universe)}M) at 10,000, every one enumerated by the index and skipped as an exact copy`,
);

// ── Contradiction scan, tag pass: the audit's cells ──────────────────────────

const TOPIC_OVERLAP_FLOOR = 0.4; // the contradictionScan default
const UNCAPPED = Number.MAX_SAFE_INTEGER;
let scanGrowth: number | null = null;
if (generatePairs) {
  const scanIndexed = new Map<number, number>();
  for (const n of AUDIT_SCALES) {
    const corpus = makeTagCorpus(n);
    const universe = pairUniverse(n);
    const ordered = [...corpus].sort((left, right) => left.frontmatter.id.localeCompare(right.frontmatter.id));
    const lowered = ordered.map((memory) => new Set((memory.frontmatter.tags ?? []).map((tag) => tag.toLowerCase())));
    const index: CandidateIndex = buildJaccardCandidateIndex(lowered, TOPIC_OVERLAP_FLOOR);
    let indexed = 0;
    for (let at = 0; at < lowered.length; at += 1) indexed += index.after(at).length;
    scanIndexed.set(n, indexed);
    const reference = everyPairScan(corpus, TOPIC_OVERLAP_FLOOR, UNCAPPED);
    const started = performance.now();
    const result = await generatePairs(
      asMemories(corpus),
      () => undefined,
      { enabled: true, topicOverlapFloor: TOPIC_OVERLAP_FLOOR, maxPairsPerRun: UNCAPPED, cooldownDays: 30 },
      undefined,
      new Map(),
    );
    const ms = performance.now() - started;
    const shipped = result.pairs.map((pair) => [pair.idA, pair.idB].sort().join("|")).sort();
    if (JSON.stringify(shipped) !== JSON.stringify(reference)) {
      fail(
        `output identity broke at n=${n}: the every-pair tag reference queued ${reference.length} candidates and the indexed scan ${shipped.length}` +
          " — the #4044 contract changed; update teardown #1 receipts",
      );
    }
    receipt(
      `ablation | contradiction scan, sparse tags | audit-shaped | n=${fmt(n)} | every-pair pairs ${fmt(universe)} (model)` +
        ` | indexed ${fmt(indexed)} | reduction ${(universe / Math.max(indexed, 1)).toFixed(0)}x` +
        ` | queued ${shipped.length} (entity strategy + tag pass), every-pair reference identical`,
    );
    receipt(
      `timing (informational, one run per cell) | contradiction scan, sparse tags | n=${fmt(n)} | ${ms.toFixed(1)} ms | queued=${shipped.length}`,
    );
  }
  scanGrowth = (scanIndexed.get(2000) ?? 0) > 0 ? (scanIndexed.get(10000) ?? 0) / (scanIndexed.get(2000) ?? 1) : 0;
  cited(
    `indexed ${fmt(scanIndexed.get(2000) ?? 0)} → ${fmt(scanIndexed.get(5000) ?? 0)} → ${fmt(scanIndexed.get(10000) ?? 0)} candidates` +
      ` at the audit's scales, ${scanGrowth.toFixed(2)}x`,
  );
  citedRow("Contradiction scan, tag pass | sparse tags", [
    ...AUDIT_SCALES.map((n) => fmt(scanIndexed.get(n) ?? 0)),
    `${scanGrowth.toFixed(2)}x`,
  ]);
  if (scanGrowth >= 15) {
    fail(
      `SHAPE FAIL: tag-indexed growth 10000/2000 = ${scanGrowth.toFixed(2)}x looks quadratic (>= 15; pure pair scans grow ~${EVERY_PAIR_GROWTH.toFixed(0)}x)`,
    );
  }
  receipt(
    `ablation shape | contradiction scan, sparse tags: indexed growth 10000/2000 = ${scanGrowth.toFixed(2)}x against every-pair ${EVERY_PAIR_GROWTH.toFixed(2)}x (gate < 15x) — post-fix shape OK`,
  );
} else {
  receipt(scanSkip);
}

// ── The snapshot ledger and honest_negative_results, re-derived from the draft

const ledgerRows = [...draft.matchAll(/^\| (\d+) \| (open|closed) \|/gm)].map((match) => ({
  number: Number(match[1]),
  state: match[2] === "open" ? ("open" as const) : ("closed" as const),
}));
if (ledgerRows.length !== 29) {
  fail(`snapshot ledger table holds ${ledgerRows.length} issues, cited as 29 — update teardown #1 receipts`);
}
const snapshotOpen = ledgerRows.filter((row) => row.state === "open").length;
const snapshotClosed = ledgerRows.length - snapshotOpen;
const snapshotMin = Math.min(...ledgerRows.map((row) => row.number));
const snapshotMax = Math.max(...ledgerRows.map((row) => row.number));
if (snapshotMin !== 4039 || snapshotMax !== 4108) {
  fail(`snapshot ledger range is #${snapshotMin}..#${snapshotMax}, cited as #4039..#4108 — update teardown #1 receipts`);
}
cited(`${ledgerRows.length} issues: ${snapshotOpen} open, ${snapshotClosed} closed`);
cited(`${snapshotOpen} of ${ledgerRows.length} issues were still open`);
cited(`Two of the day's ${ledgerRows.length} findings`);
const snapshotByNumber = new Map(ledgerRows.map((row) => [row.number, row.state]));
receipt(
  `ledger (snapshot, refactor time 2026-12-25): ${ledgerRows.length} issues, ${snapshotOpen} open / ${snapshotClosed} closed` +
    ` (audit range #${snapshotMin}..#${snapshotMax}) — from ${draftPath.split("/").pop()}`,
);

const negativeHeader = draft.indexOf("## honest_negative_results");
if (negativeHeader < 0) fail("honest_negative_results section missing — teardowns/README.md requires it");
const nextSection = draft.indexOf("\n## ", negativeHeader + 4);
const negativeSection = draft.slice(negativeHeader, nextSection < 0 ? draft.length : nextSection);
const negativeItems = [...negativeSection.matchAll(/^(\d+)\. \*\*/gm)].map((match) => Number(match[1]));
if (negativeItems.length !== 8 || negativeItems.some((value, at) => value !== at + 1)) {
  fail(`honest_negative_results holds ${negativeItems.length} numbered items, cited as 8 — update the repro script's negative receipts`);
}
receipt(`honest_negative_results: ${negativeItems.length} items parsed; each re-derived below with snapshot and live states`);

interface LiveIssue {
  number: number;
  state: string;
  closedAt: string | null;
  body?: string;
}
let live: LiveIssue[] | null = null;
if (livePath && livePath !== "-" && existsSync(livePath)) {
  const raw = readFileSync(livePath, "utf8").trim();
  try {
    // SAFETY: gh prints --json number,state,closedAt,body as exactly this array; the shell requested those fields and nothing else.
    live = raw ? (JSON.parse(raw) as LiveIssue[]) : null;
  } catch {
    receipt("ledger (live): unparseable gh output — snapshot only");
  }
}

const liveByNumber = new Map<number, LiveIssue>();
const liveState = (number: number): string => {
  const issue = liveByNumber.get(number);
  return issue ? (issue.state === "OPEN" ? "open" : "closed") : "live unavailable";
};
const snapshotState = (number: number): string => {
  const state = snapshotByNumber.get(number);
  if (!state) fail(`honest_negative_results cites #${number}, but the snapshot ledger table lacks it — update teardown #1 receipts`);
  return state;
};
/** Where a finding came from, as its live issue body states it (empty when offline). */
const liveProvenance = (number: number, needle: string): string => {
  if (!liveByNumber.has(number)) return " (live unavailable)";
  const cites = (liveByNumber.get(number)?.body ?? "").toLowerCase().includes(needle.toLowerCase());
  return ` (${liveState(number)} live; body ${cites ? "cites" : "does not cite"} "${needle}")`;
};

if (live) {
  const inRange = live.filter((issue) => issue.number >= snapshotMin && issue.number <= snapshotMax);
  if (inRange.length < ledgerRows.length) {
    fail(`live ledger recount found ${inRange.length} issues in #${snapshotMin}..#${snapshotMax}, expected >= ${ledgerRows.length}`);
  }
  const liveOpen = inRange.filter((issue) => issue.state === "OPEN").length;
  for (const issue of inRange) liveByNumber.set(issue.number, issue);
  receipt(
    `ledger (live): ${inRange.length} issues filed ${auditDate} — ${liveOpen} open / ${inRange.length - liveOpen} closed` +
      ` (audit range #${snapshotMin}..#${snapshotMax}), via gh issue list`,
  );
  const drift: string[] = [];
  for (const row of ledgerRows) {
    const issue = liveByNumber.get(row.number);
    if (!issue) fail(`snapshot issue #${row.number} is absent from the live ledger — update teardown #1 receipts`);
    if (liveState(row.number) !== row.state) {
      drift.push(`#${row.number} ${row.state} -> ${liveState(row.number)}${issue.closedAt ? ` (${issue.closedAt})` : ""}`);
    }
  }
  for (const issue of inRange) {
    if (!snapshotByNumber.has(issue.number)) drift.push(`#${issue.number} is live but absent from the snapshot table`);
  }
  receipt(
    drift.length === 0
      ? `ledger drift since snapshot: none (${ledgerRows.length}/${ledgerRows.length} states match)`
      : `ledger drift since snapshot (a receipt, not a failure — the ledger, not the teardown, is the memory): ${drift.join("; ")}`,
  );
} else {
  receipt("ledger (live): unavailable (gh skipped, missing, or unauthenticated) — snapshot only");
}

cited("184.5 s");
// The addendum to negative #1 (2026-12-27) restates these; keep draft and script coupled.
cited(denseTrail);
cited(`(${denseGrowth.toFixed(2)}x; ${denseShare}% of the universe at 10,000)`);
cited(`${sparseTrail}, ${sparseGrowth.toFixed(2)}x)`);
citedRow("Governance near-duplicates | density-constant (gated)", [...AUDIT_SCALES.map((n) => fmt(indexedAt(SPARSE, n))), `${sparseGrowth.toFixed(2)}x`]);
citedRow("Governance near-duplicates | first generator", [...AUDIT_SCALES.map((n) => fmt(indexedAt(DENSE, n))), `${denseGrowth.toFixed(2)}x`]);
receipt(
  `negative #1: the pre-fix headline (184.5 s at 10,000) is not reproducible by design — #4044 removed the quadratic scans.` +
    ` 10,000 cell, fixed budget: the index enumerates ${fmt(indexedAt(SPARSE, 10000))} of ${fmt(universe10k)} pairs on the density-constant corpus` +
    ` (shipped pass ${governanceMs.get(SPARSE)?.get(10000)?.toFixed(0) ?? "n/a"} ms here, informational) and ${fmt(indexedAt(DENSE, 10000))} on the` +
    ` first generator's corpus (fixed vocabulary, chained copies), which stays quadratic-shaped (${denseGrowth.toFixed(2)}x; ${denseTrail}).` +
    ` Scoped on purpose: the look-alike worst case still enumerates every pair (${fmt(worst10k.indexed)} at 10,000) and returns none`,
);
receipt(
  `negative #2: single-run methodology — one run per cell, no repeats, no variance; read the ratio, not the absolute times:` +
    ` indexed 10000/2000 = ${sparseGrowth.toFixed(2)}x (governance)` +
    (scanGrowth === null ? " (tag pass skipped: no install)" : ` and ${scanGrowth.toFixed(2)}x (tag pass)`) +
    ` on density-constant corpora against every-pair ${EVERY_PAIR_GROWTH.toFixed(2)}x`,
);
receipt(
  "negative #3: synthetic corpora only — generated with a seeded LCG (seed 20261224); their category and tag distributions" +
    " match no real memory directory, and no transfer to production stores is claimed",
);
receipt(
  `negative #4: two of the day's ${ledgerRows.length} findings were not remnic defects — #4085 (cross-spawn CVE in the lockfile) snapshot` +
    ` ${snapshotState(4085)}${liveProvenance(4085, "Dependabot critical alert")};` +
    ` #4103 (transformers 5.25 dropped warmup_ratio) snapshot ${snapshotState(4103)}${liveProvenance(4103, "install-and-run review on #3901")}`,
);
receipt(
  `negative #5: two flaky tests observed once each, not reproduced on demand — #4071 snapshot ${snapshotState(4071)} (${liveState(4071)} live),` +
    ` #4090 snapshot ${snapshotState(4090)} (${liveState(4090)} live); this script does not attempt a reproduction`,
);
receipt(
  `negative #6: the fix did not clear the ledger — #4043 (per-run costs left) snapshot ${snapshotState(4043)} (${liveState(4043)} live);` +
    ` #4054 snapshot ${snapshotState(4054)} (${liveState(4054)} live), the four further quadratic-shaped costs found after #4044`,
);
receipt(
  `negative #7: not everything filed was measured — #4084 snapshot ${snapshotState(4084)} (${liveState(4084)} live),` +
    ` #4093 snapshot ${snapshotState(4093)} (${liveState(4093)} live); receipts of mechanism, not of production magnitude`,
);
receipt(
  `negative #8: the audit did not finish its backlog — ${snapshotOpen} of ${ledgerRows.length} issues open in the snapshot` +
    ` (refactor time 2026-12-25), including the data-loss-shaped encrypted-backup corruption #4069` +
    ` (snapshot ${snapshotState(4069)}, ${liveState(4069)} live)`,
);
