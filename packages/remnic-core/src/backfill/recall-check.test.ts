import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  baselineFromScore,
  computeRecallDelta,
  hashBackfillQuestions,
  inferQuestionLanguage,
  loadBackfillQuestions,
  normalizeRecallText,
  scoreBackfillRecall,
} from "./recall-check.js";
import type { BackfillQuestion } from "./types.js";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-backfill-recall-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const MULTILINGUAL_QUESTIONS: BackfillQuestion[] = [
  { question: "Which editor do I use for coding?", answer: "Neovim" },
  { question: "Какие ответы я предпочитаю?", answer: "короткие" },
  { question: "我喜欢用什么写数据分析脚本？", answer: "Python" },
  { question: "What time do I usually wake up?", answer: "6am", language: "en" },
];

test("loadBackfillQuestions reads a JSON question set and rejects bad shapes", async () => {
  await withDir(async (dir) => {
    const goodPath = path.join(dir, "questions.json");
    await writeFile(
      goodPath,
      JSON.stringify([
        { question: "Which editor?", answer: "Neovim" },
        { question: "Какие ответы?", answer: "короткие", language: "ru" },
      ]),
      "utf8",
    );
    const questions = await loadBackfillQuestions(goodPath);
    assert.deepEqual(questions, [
      { question: "Which editor?", answer: "Neovim" },
      { question: "Какие ответы?", answer: "короткие", language: "ru" },
    ]);

    const badPath = path.join(dir, "bad.json");
    await writeFile(badPath, JSON.stringify([{ question: "missing answer" }]), "utf8");
    await assert.rejects(() => loadBackfillQuestions(badPath), /must be a JSON array/);

    const notJson = path.join(dir, "not-json.json");
    await writeFile(notJson, "not json", "utf8");
    await assert.rejects(() => loadBackfillQuestions(notJson), /not valid JSON/);
  });
});

test("loadBackfillQuestions rejects reserved prototype keys as language", async () => {
  await withDir(async (dir) => {
    const badPath = path.join(dir, "bad-language.json");
    await writeFile(
      badPath,
      JSON.stringify([{ question: "Which editor?", answer: "Neovim", language: "__proto__" }]),
      "utf8",
    );
    await assert.rejects(() => loadBackfillQuestions(badPath), /reserved prototype key/);
  });
});

test("inferQuestionLanguage detects scripts and defaults to English", () => {
  assert.equal(inferQuestionLanguage("Which editor do I use?"), "en");
  assert.equal(inferQuestionLanguage("Какие ответы я предпочитаю?"), "ru");
  assert.equal(inferQuestionLanguage("我喜欢用什么写数据分析脚本？"), "zh");
  assert.equal(inferQuestionLanguage("どのエディタを使いますか？"), "ja");
  assert.equal(inferQuestionLanguage("어떤 편집기를 사용하나요?"), "ko");
});

test("normalizeRecallText folds case, width and whitespace", () => {
  assert.equal(normalizeRecallText("  Ｐｙｔｈｏｎ   IS  great "), "python is great");
  assert.equal(normalizeRecallText("КОРОТКИЕ"), "короткие");
});

test("scoreBackfillRecall scores multilingual questions and tallies by language", async () => {
  const memories = [
    "I use Neovim for all my coding.",
    "Я предпочитаю короткие ответы.",
    "我用 Python 写数据分析脚本。",
    "I never drink coffee after 2pm and wake up at 6 am.",
  ];
  const score = await scoreBackfillRecall(MULTILINGUAL_QUESTIONS, async (question) => {
    return memories.filter((memory) =>
      question.includes("editor")
        ? memory.includes("Neovim")
        : question.includes("Какие")
          ? memory.includes("короткие")
          : question.includes("数据")
            ? memory.includes("Python")
            : memory.includes("6"),
    );
  });
  assert.equal(score.total, 4);
  assert.equal(score.hits, 4);
  assert.equal(score.rate, 1);
  assert.deepEqual({ ...score.byLanguage }, {
    en: { hits: 2, total: 2 },
    ru: { hits: 1, total: 1 },
    zh: { hits: 1, total: 1 },
  });
  assert.deepEqual(
    score.results.map((result) => [result.language, result.hit]),
    [
      ["en", true],
      ["ru", true],
      ["zh", true],
      ["en", true],
    ],
  );
  assert.equal(score.questionsHash, hashBackfillQuestions(MULTILINGUAL_QUESTIONS));
});

test("scoreBackfillRecall treats a miss when recall returns nothing relevant", async () => {
  const score = await scoreBackfillRecall(MULTILINGUAL_QUESTIONS, async () => ["unrelated text"]);
  assert.equal(score.hits, 0);
  assert.equal(score.rate, 0);
  assert.equal(score.results.every((result) => result.hit === false), true);
});

test("scoreBackfillRecall applies full Unicode case folding (ß matches SS)", async () => {
  assert.equal(normalizeRecallText("Straße"), "strasse");
  const score = await scoreBackfillRecall(
    [{ question: "Which street name?", answer: "Straße" }],
    async () => ["the street is STRASSE"],
  );
  assert.equal(score.hits, 1);
});

test("scoreBackfillRecall matches answers that differ only in case or spacing", async () => {
  const score = await scoreBackfillRecall(
    [
      { question: "What time do I wake up?", answer: "6am" },
      { question: "What db did we pick?", answer: "PostgreSQL" },
    ],
    async (question) =>
      question.includes("wake") ? ["you wake up at 6 am"] : ["we chose POSTGRESQL for atlas"],
  );
  assert.equal(score.hits, 2);
});

test("hashBackfillQuestions distinguishes entries that differ only in language", () => {
  const explicit = hashBackfillQuestions([
    { question: "Which editor?", answer: "Neovim", language: "en" },
  ]);
  const variant = hashBackfillQuestions([
    { question: "Which editor?", answer: "Neovim", language: "en-US" },
  ]);
  assert.notEqual(explicit, variant);
});

test("scoreBackfillRecall keeps a __proto__ language key as an ordinary tally", async () => {
  const score = await scoreBackfillRecall(
    [{ question: "Which editor?", answer: "Neovim", language: "__proto__" }],
    async () => ["I use Neovim."],
  );
  assert.equal(score.hits, 1);
  assert.equal(Object.getPrototypeOf(score.byLanguage), null);
  assert.equal(Object.hasOwn(score.byLanguage, "__proto__"), true);
  assert.equal(Object.hasOwn(Object.prototype, "hits"), false);
  assert.deepEqual(score.byLanguage["__proto__"], { hits: 1, total: 1 });
});

test("hashBackfillQuestions is order-independent and sensitive to edits", () => {
  const forward = hashBackfillQuestions(MULTILINGUAL_QUESTIONS);
  const reversed = hashBackfillQuestions([...MULTILINGUAL_QUESTIONS].reverse());
  assert.equal(forward, reversed);
  const edited = hashBackfillQuestions([
    ...MULTILINGUAL_QUESTIONS.slice(0, 3),
    { ...MULTILINGUAL_QUESTIONS[3], answer: "7am" },
  ]);
  assert.notEqual(forward, edited);
});

test("computeRecallDelta reports hits and rate change against a recorded baseline", async () => {
  const questions: BackfillQuestion[] = [
    { question: "Which editor do I use?", answer: "Neovim" },
    { question: "Which database?", answer: "PostgreSQL" },
  ];
  const before = await scoreBackfillRecall(questions, async () => []);
  const after = await scoreBackfillRecall(questions, async () => [
    "Neovim is my editor",
    "PostgreSQL is our database",
  ]);
  const baseline = baselineFromScore(before, "2026-12-20T00:00:00.000Z");
  const delta = computeRecallDelta(after.questionsHash, baseline, after);
  assert.equal(delta.baseline?.hits, 0);
  assert.equal(delta.current.hits, 2);
  assert.deepEqual(delta.delta, { hits: 2, rate: 1 });

  const withoutBaseline = computeRecallDelta(after.questionsHash, undefined, after);
  assert.equal(withoutBaseline.baseline, undefined);
  assert.equal(withoutBaseline.delta, undefined);
});
