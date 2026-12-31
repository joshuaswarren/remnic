/**
 * Builds the real-text word stream for the MMR packed-token benchmark from a
 * Project Gutenberg plain-text book on stdin. Normalization mirrors
 * `normalizeTokens` in packages/remnic-core/src/recall-mmr.ts: lowercase the
 * text, then keep every run of letters and numbers. Output is one word per
 * line, in book order. Run it through the command in README.md; the corpus
 * file's SHA-256 is pinned by the benchmark, so any drift shows up there.
 */
import { readFileSync } from "node:fs";

const START_RE = /\*\*\* ?START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\n/;
const END_RE = /\*\*\* ?END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\n/;

const raw = readFileSync(0, "utf8");
const start = raw.search(START_RE);
const end = raw.search(END_RE);
if (start === -1 || end === -1 || end <= start) {
  console.error("no Project Gutenberg START/END markers found; is this a raw ebook file?");
  process.exit(1);
}
// Slice from the line AFTER the START marker: the marker itself is boilerplate,
// not book text.
const bodyStart = raw.indexOf("\n", start);
if (bodyStart === -1) {
  console.error("the START marker line has no following newline");
  process.exit(1);
}

const body = raw.slice(bodyStart + 1, end);
const words = body.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
process.stdout.write(words.join("\n") + "\n");
console.error(`kept ${words.length} words from ${body.length} characters of book text`);
