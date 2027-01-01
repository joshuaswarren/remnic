/**
 * Builds snippets.txt from LongMemEval-S. README.md has the download and its checksum.
 *
 *   node --import tsx pack-snippets.mts longmemeval_s_cleaned.json > snippets.txt
 *   node --import tsx pack-snippets.mts longmemeval_s_cleaned.json --text > snippets.raw.txt
 *
 * For every fifth question, ranks the turns of its chat history with BM25 and keeps
 * the best 40. Each output line is one snippet: its score, a tab, and its words, each
 * replaced by a number. --text keeps the text.
 */
import { readFileSync } from "node:fs";

const EVERY = 5;
const POOL = 40;
/** Remnic's fallback searches cut a memory to this many characters. */
const SNIPPET_CHARS = 400;
const K1 = 1.2;
const B = 0.75;

type Question = { question: string; haystack_sessions: { content: string }[][] };

const [file, flag] = process.argv.slice(2);
if (!file) throw new Error("usage: pack-snippets.mts longmemeval_s_cleaned.json [--text]");

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function rank(question: string, turns: string[]): { score: number; text: string }[] {
  const docs = turns.map((text) => {
    const counts = new Map<string, number>();
    const words = wordsOf(text);
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
    return { text, counts, length: words.length };
  });
  const meanLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length;
  const terms = [...new Set(wordsOf(question))].map((word) => {
    const containing = docs.filter((doc) => doc.counts.has(word)).length;
    return { word, idf: Math.log(1 + (docs.length - containing + 0.5) / (containing + 0.5)) };
  });
  const scored = docs.map(({ text, counts, length }) => {
    let score = 0;
    for (const { word, idf } of terms) {
      const count = counts.get(word) ?? 0;
      score += (idf * count * (K1 + 1)) / (count + K1 * (1 - B + (B * length) / meanLength));
    }
    return { score, text };
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, POOL);
}

/** The kernel compares scripts written without spaces one character at a time. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const tokensOf = (text: string): string[] =>
  wordsOf(text).flatMap((word) => (UNSPACED.test(word) ? [...word] : [word]));

const numbers = new Map<string, number>();
const numberOf = (word: string): number => {
  if (!numbers.has(word)) numbers.set(word, numbers.size);
  return numbers.get(word)!;
};

// SAFETY: README.md pins the SHA-256 of the input file, and every record in it has these fields.
const questions = JSON.parse(readFileSync(file, "utf8")) as Question[];
for (const { question, haystack_sessions } of questions.filter((_, i) => i % EVERY === 0)) {
  const top = rank(question, haystack_sessions.flat().map((turn) => turn.content));
  for (const { score, text } of top) {
    const snippet = text.slice(0, SNIPPET_CHARS).replace(/\s+/g, " ");
    const body = flag === "--text" ? snippet : tokensOf(snippet).map(numberOf).join(" ");
    console.log(`${(score / top[0]!.score).toFixed(4)}\t${body}`);
  }
}
