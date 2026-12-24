import assert from "node:assert/strict";
import test from "node:test";

import type { MemoryFile } from "../types.js";
import {
  compareCanonicalPreference,
  findSemanticDuplicatePairs,
  normalizeContent,
} from "./semantic-duplicate-candidates.js";

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function memory(
  id: string,
  content: string,
  overrides: Partial<MemoryFile["frontmatter"]> = {},
): MemoryFile {
  return {
    path: `/memories/${id}.md`,
    content,
    frontmatter: {
      id,
      category: "fact",
      created: "2026-05-17T00:00:00.000Z",
      updated: "2026-05-17T00:00:00.000Z",
      source: "test",
      confidence: 0.9,
      confidenceTier: "explicit",
      tags: [],
      ...overrides,
    },
  };
}

/**
 * The pass this module replaced: every memory against every earlier one.
 * Kept here as the definition of the answer the indexed pass must give.
 */
function everyPairReference(activeMemories: MemoryFile[]): Array<[candidate: string, canonical: string]> {
  const tokenize = (content: string): string[] => [
    ...new Set(
      normalizeContent(content)
        .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
        .split(" ")
        .filter((token) => token.length >= 4),
    ),
  ];
  const ordered = [...activeMemories].sort(compareCanonicalPreference);
  const tokensById = new Map(ordered.map((entry) => [entry.frontmatter.id, tokenize(entry.content)] as const));
  const claimed = new Set<string>();
  const pairs: Array<[string, string]> = [];

  for (let candidateIndex = 1; candidateIndex < ordered.length; candidateIndex += 1) {
    const candidate = ordered[candidateIndex];
    if (claimed.has(candidate.frontmatter.id)) continue;
    const candidateTokens = tokensById.get(candidate.frontmatter.id) ?? [];
    if (candidateTokens.length < 6) continue;
    for (let canonicalIndex = 0; canonicalIndex < candidateIndex; canonicalIndex += 1) {
      const canonical = ordered[canonicalIndex];
      if (canonical.frontmatter.category !== candidate.frontmatter.category) continue;
      const canonicalRef = canonical.frontmatter.entityRef?.trim();
      const candidateRef = candidate.frontmatter.entityRef?.trim();
      if (canonicalRef && candidateRef && canonicalRef !== candidateRef) continue;
      if (normalizeContent(canonical.content) === normalizeContent(candidate.content)) continue;
      const canonicalTokens = tokensById.get(canonical.frontmatter.id) ?? [];
      if (canonicalTokens.length < 6) continue;
      const shorter = Math.min(candidateTokens.length, canonicalTokens.length);
      const longer = Math.max(candidateTokens.length, canonicalTokens.length);
      if (shorter / longer < 0.6) continue;
      const shared = candidateTokens.filter((token) => canonicalTokens.includes(token)).length;
      if (shared / (candidateTokens.length + canonicalTokens.length - shared) < 0.66) continue;
      pairs.push([candidate.frontmatter.id, canonical.frontmatter.id]);
      claimed.add(candidate.frontmatter.id);
      break;
    }
  }
  return pairs;
}

function randomCorpus(seed: number, count: number): MemoryFile[] {
  const random = seededRandom(seed);
  const word = (): string => `word${Math.floor(random() ** 2 * 120)}x`;
  const corpus: MemoryFile[] = [];
  for (let index = 0; index < count; index += 1) {
    let words: string[];
    if (index > 5 && random() < 0.35) {
      // A reworded copy of an earlier memory: some land above the floor, some below.
      words = corpus[Math.floor(random() * index)].content.split(" ");
      const edits = Math.floor(random() * 4);
      for (let edit = 0; edit < edits; edit += 1) {
        if (random() < 0.5) words[Math.floor(random() * words.length)] = word();
        else words.push(word());
      }
      if (random() < 0.2) words = words.map((entry) => entry.toUpperCase());
    } else {
      words = Array.from({ length: 3 + Math.floor(random() * 14) }, word);
    }
    corpus.push(
      memory(random() < 0.03 && index > 0 ? `m-${index - 1}` : `m-${index}`, words.join(" "), {
        category: random() < 0.7 ? "fact" : "preference",
        confidence: [0.9, 0.8, 0.7][Math.floor(random() * 3)],
        created: new Date(1_750_000_000_000 + Math.floor(random() * 1e9)).toISOString(),
        entityRef: random() < 0.3 ? `entity-${Math.floor(random() * 4)}` : undefined,
      }),
    );
  }
  return corpus;
}

test("the indexed pass pairs the same memories as comparing every memory to every earlier one", () => {
  let pairsSeen = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const corpus = randomCorpus(seed, 260);
    const expected = everyPairReference(corpus);
    const actual = findSemanticDuplicatePairs(corpus).map(
      ({ candidate, canonical }): [string, string] => [candidate.frontmatter.id, canonical.frontmatter.id],
    );
    assert.deepEqual(actual, expected, `seed ${seed}`);
    pairsSeen += expected.length;
  }
  assert.ok(pairsSeen > 50, `the corpora must hold near-duplicates to compare (saw ${pairsSeen})`);
});

test("copies of one memory are not normalized again for every other copy", () => {
  const copies = 60;
  const text = "The deployment pipeline publishes release candidates every Tuesday morning after review";
  let contentReads = 0;
  const corpus = Array.from({ length: copies }, (_, index): MemoryFile => {
    const copy = memory(`copy-${index}`, text, { created: new Date(1_750_000_000_000 + index * 1000).toISOString() });
    Object.defineProperty(copy, "content", {
      get() {
        contentReads += 1;
        return text;
      },
    });
    return copy;
  });
  corpus.push(
    memory("reworded", text.replace("morning", "evening"), { created: "2026-12-01T00:00:00.000Z", confidence: 0.5 }),
  );

  const pairs = findSemanticDuplicatePairs(corpus);

  // The copies are left to the exact-duplicate rule; the rewording repeats the first of them.
  assert.deepEqual(
    pairs.map(({ candidate, canonical }) => [candidate.frontmatter.id, canonical.frontmatter.id]),
    [["reworded", "copy-0"]],
  );
  // Once for its words and once for its normalized text. Normalizing the
  // earlier copy for every pair read each text about `copies / 2` times more.
  assert.ok(contentReads <= copies * 3, `read the text of ${copies} copies ${contentReads} times`);
});

test("a reworded memory is paired with the preferred memory it repeats", () => {
  const preferred = memory(
    "preferred",
    "The deployment pipeline publishes release candidates every Tuesday morning after review",
    { confidence: 0.95 },
  );
  const reworded = memory(
    "reworded",
    "The deployment pipeline publishes release candidates every Tuesday evening after review",
    { confidence: 0.8 },
  );
  const exactCopy = memory("copy", `  ${preferred.content.toUpperCase()}  `, { confidence: 0.7 });
  const otherCategory = memory("other-category", reworded.content, { category: "preference", confidence: 0.6 });
  const unrelated = memory(
    "unrelated",
    "Quarterly budget planning happens during the offsite retreat near the mountain lodge",
    { confidence: 0.5 },
  );

  const pairs = findSemanticDuplicatePairs([unrelated, otherCategory, exactCopy, reworded, preferred]);

  // The exact copy repeats `reworded` nearly word for word, and is not an exact copy of it.
  assert.deepEqual(
    pairs.map(({ candidate, canonical }) => [candidate.frontmatter.id, canonical.frontmatter.id]),
    [
      ["reworded", "preferred"],
      ["copy", "reworded"],
    ],
  );
});
