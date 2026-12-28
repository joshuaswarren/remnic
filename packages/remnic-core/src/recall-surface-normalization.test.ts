import assert from "node:assert/strict";
import test from "node:test";

import {
  normalizeRecallSurface,
  normalizeRecallTokens,
  parseRecallSearchQuery,
  scoreRecallSearchText,
} from "./recall-tokenization.js";

test("N1 unifies width, quotes, dashes, Latin accents and case", () => {
  assert.equal(normalizeRecallSurface("ＣＡＦÉ Naïve “Résumé”"), 'cafe naive "resume"');
  assert.equal(normalizeRecallSurface("state—of—the—art"), "state of the art");
});

test("N1 keeps the marks that carry meaning outside Latin script", () => {
  for (const word of ["がぎぐ", "हिन्दी", "ไม้", "한국어", "й"]) {
    assert.equal(normalizeRecallSurface(word), word.normalize("NFKC"));
  }
});

test("N2 expands contractions, drops possessives and maps British spellings", () => {
  assert.equal(normalizeRecallSurface("We can't and won't; it’s the user's colour"), "we can not and will not; it is the user color");
  assert.equal(normalizeRecallSurface("organisation behaviour centres modelled"), "organization behavior centers modeled");
  assert.equal(normalizeRecallSurface("O'Brien"), "o'brien");
});

test("contractions see normalized punctuation, and plain text still gets lexical folding", () => {
  assert.equal(normalizeRecallSurface("ＷＥ＇ＬＬ test what’s next; I′m ready"), "we will test what is next; i am ready");
  assert.equal(normalizeRecallSurface("COLOUR-coded soooon"), "color coded soon");
});

test("N2 caps repeated letters only in ordinary words", () => {
  assert.equal(normalizeRecallSurface("sooo sooooo cooool"), "soo soo cool");
  for (const kept of ["www", "viii", "deadbeefff01", "10000", "PR#3000"]) {
    assert.equal(normalizeRecallSurface(kept), kept.toLowerCase());
  }
});

test("quoted phrases bypass normalization; prose around them does not", () => {
  const query = parseRecallSearchQuery('the organisation "colour scheme" isn’t “Résumé”');
  assert.deepEqual(query.phrases, ["colour scheme", "Résumé"]);
  assert.ok(query.tokens.includes("organization"));
  assert.ok(!query.tokens.includes("color"));
  assert.deepEqual(query.phraseTokens, normalizeRecallTokens("colour scheme Résumé"));

  assert.equal(scoreRecallSearchText(parseRecallSearchQuery('"colour scheme"'), "Our Colour\n  Scheme is teal."), 1);
  assert.equal(scoreRecallSearchText(parseRecallSearchQuery('"colour scheme"'), "Our color palette."), 0);
  assert.equal(scoreRecallSearchText(parseRecallSearchQuery("colour"), "Our color palette."), 1);
});

test("term groups cover the spellings a raw index may hold", () => {
  const groups = parseRecallSearchQuery("color don't soooo state-of-the-art").termGroups;
  assert.deepEqual(groups, [["color", "colour"], ["don", "not"], ["soooo", "soo"], ["state"], ["art"]]);
});

test("an unmatched quote is ordinary prose", () => {
  const query = parseRecallSearchQuery('a 6" colour wheel');
  assert.deepEqual(query.phrases, []);
  assert.ok(query.tokens.includes("color"));
});

test("a verbatim phrase outranks the same words apart, and never matches inside a word", () => {
  const scheme = parseRecallSearchQuery('"colour scheme"');
  assert.equal(scoreRecallSearchText(scheme, "The colour scheme is teal."), 1);
  const apart = scoreRecallSearchText(scheme, "The scheme sets the colour.");
  assert.ok(apart > 0 && apart < 1);
  assert.equal(scoreRecallSearchText(parseRecallSearchQuery('"organ"'), "Our organization behavior notes."), 0);
  assert.equal(scoreRecallSearchText(parseRecallSearchQuery('"organ"'), "An organ, donated."), 1);
  assert.equal(scoreRecallSearchText(parseRecallSearchQuery('"東京"'), "東京都の天気"), 1);
});

test("term groups keep joined characters and spend the budget on distinct words", () => {
  assert.deepEqual(parseRecallSearchQuery("東 京").termGroups, [["東"], ["京"], ["東京"]]);
  assert.deepEqual(parseRecallSearchQuery(`${"alpha ".repeat(16)}bravo`).termGroups, [["alpha"], ["bravo"]]);
});
