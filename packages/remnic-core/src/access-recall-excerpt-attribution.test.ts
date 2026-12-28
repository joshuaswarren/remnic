import assert from "node:assert/strict";
import test from "node:test";

import { attributeRawExcerpts } from "./access-recall-excerpt-attribution.js";
import type { EngramAccessMemorySummary } from "./access-service.js";
import type { MemoryFile } from "./types.js";

type RawExcerpts = NonNullable<EngramAccessMemorySummary["rawExcerpts"]>;

const QUOTE_A = "the staging deploy runs every Tuesday at noon";
const QUOTE_B = "release notes are drafted in the shared changelog";

function memory(id: string, quotes: string[]): MemoryFile {
  return {
    path: `/synthetic/${id}.md`,
    content: id,
    frontmatter: {
      id,
      category: "fact",
      confidence: 0.8,
      confidenceTier: "explicit",
      created: "2026-01-01T00:00:00.000Z",
      updated: "2026-01-01T00:00:00.000Z",
      source: "extraction",
      tags: [],
      sources: quotes.map((quote, index) => ({
        sessionKey: "session-1",
        observedAt: `2026-01-01T00:0${index}:00.000Z`,
        quote,
      })),
    },
  };
}

function excerpt(turnIndex: number, content: string): RawExcerpts[number] {
  return { turnIndex, role: "user", content, sessionId: "session-1" };
}

test("attributeRawExcerpts leaves every result empty when there are no excerpts", () => {
  assert.deepEqual(attributeRawExcerpts([memory("m1", [QUOTE_A]), memory("m2", [])], undefined), [
    undefined,
    undefined,
  ]);
});

test("attributeRawExcerpts attaches an empty excerpt set to the first result only", () => {
  assert.deepEqual(attributeRawExcerpts([memory("m1", []), memory("m2", [])], []), [[], undefined]);
  assert.deepEqual(attributeRawExcerpts([], [excerpt(0, QUOTE_A)]), []);
});

test("attributeRawExcerpts keeps every excerpt on the first result when no memory has quotes", () => {
  const excerpts = [excerpt(0, `user said ${QUOTE_A}`), excerpt(1, "unrelated context")];

  assert.deepEqual(attributeRawExcerpts([memory("m1", []), memory("m2", [])], excerpts), [excerpts, undefined]);
});

test("attributeRawExcerpts moves a matching excerpt to its result and keeps the rest on the first in transcript order", () => {
  const excerpts = [
    excerpt(0, "unclaimed opening context"),
    excerpt(1, `note: ${QUOTE_B}.`),
    excerpt(2, `we agreed ${QUOTE_A}`),
    excerpt(3, "unclaimed closing context"),
  ];

  const attributed = attributeRawExcerpts(
    [memory("m1", [QUOTE_A]), memory("m2", [QUOTE_B]), memory("m3", ["a quote that appears in no excerpt"])],
    excerpts
  );

  assert.deepEqual(attributed, [[excerpts[0], excerpts[2], excerpts[3]], [excerpts[1]], undefined]);
});

test("attributeRawExcerpts gives a shared quote to the earliest matching result", () => {
  const excerpts = [excerpt(0, "opening"), excerpt(1, QUOTE_A)];

  const attributed = attributeRawExcerpts(
    [memory("m1", []), memory("m2", [QUOTE_A]), memory("m3", [QUOTE_A])],
    excerpts
  );

  assert.deepEqual(attributed, [[excerpts[0]], [excerpts[1]], undefined]);
});

test("attributeRawExcerpts lets one result claim several excerpts through any of its quotes", () => {
  const excerpts = [excerpt(0, QUOTE_B), excerpt(1, "between"), excerpt(2, QUOTE_A)];

  const attributed = attributeRawExcerpts([memory("m1", []), memory("m2", [QUOTE_A, QUOTE_B])], excerpts);

  assert.deepEqual(attributed, [[excerpts[1]], [excerpts[0], excerpts[2]]]);
});

test("attributeRawExcerpts ignores quotes shorter than 24 characters after trimming", () => {
  const shortQuote = "deploy on Tuesday";
  const paddedQuote = `   ${shortQuote}            `;
  assert.ok(paddedQuote.length >= 24);
  const excerpts = [excerpt(0, "we deploy on Tuesday at noon")];

  const attributed = attributeRawExcerpts(
    [memory("m1", []), memory("m2", [shortQuote]), memory("m3", [paddedQuote])],
    excerpts
  );

  assert.deepEqual(attributed, [excerpts, undefined, undefined]);
});
