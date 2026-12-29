import assert from "node:assert/strict";
import test from "node:test";
import {
  countRecallTokenOverlap, normalizeRecallSurface, normalizeRecallTokenSet,
  parseRecallSearchQuery, scoreRecallSearchText,
} from "./recall-tokenization.js";

// One word of an unspaced script sends the whole text down the character-by-character path.
const SLOW_PATH_WORD = "漢";

test("text without unspaced scripts gets the same tokens on the fast path as on the full path", () => {
  const texts = [
    "The kestrel and the lantern, why did it fall?",
    "naïve café résumé — ÅNGSTRÖM übergröße",
    "x y1 42 a-b_c foo.bar/baz user@example.com",
    "e\u0301te\u0301 a\u0308pfel",
    "Привет мир, это проверка с короткими но за",
    "ελληνικά και άλλα πρ",
    "שלום עולם مرحبا بالعالم हिन्दी शब्द",
    "한국어 단어 하나",
    "\u00a0 \t\n ",
    "",
    "123 1 22 333",
  ];
  for (const text of texts) {
    for (const options of [{}, { minTokenLength: 1 }, { minTokenLength: 5 }]) {
      for (const stopWords of [[], ["Kestrel", "café"]]) {
        const full = normalizeRecallTokenSet(`${text} ${SLOW_PATH_WORD}`, stopWords, options);
        assert.ok(full.delete(SLOW_PATH_WORD));
        assert.deepEqual(new Set(normalizeRecallTokenSet(text, stopWords, options)), full, JSON.stringify({ text, options, stopWords }));
      }
    }
  }
});

test("unspaced scripts still expand into character groups", () => {
  const tokens = normalizeRecallTokenSet("Tokyo 東京都 タワー");
  for (const token of ["tokyo", "東", "東京", "東京都", "タワー"]) assert.ok(tokens.has(token), token);
});

test("prose scoring matches full surface normalization and counts each folded word once", () => {
  const texts = [
    "", " \t\n", "the this for a x1 42", "COLOUR colour COLOR color colours",
    "Re-organise/organize_organised! Centre-centers", "FOOOOD gooooood viii www b222 foo3aaa",
    "alpha,beta...gamma?delta:1.2.3", "alpha\u0000beta\u007fgamma", "aaaa iiiiiii cccc 123 aaa",
    "can't won't shan't let's team's", "Café façade – résumé", "東京の色", "colour ".repeat(500),
  ];
  const queries = [
    "colour colours organise organised centre centers", "food good viii www b222 foo3aaa",
    "alpha beta gamma delta 123 aaa", "will not let team", "cafe facade resume 東京",
  ];
  for (const text of texts) {
    for (const input of queries) {
      const query = parseRecallSearchQuery(input);
      const expected = countRecallTokenOverlap(new Set(query.tokens), normalizeRecallSurface(text));
      assert.equal(scoreRecallSearchText(query, text), expected / query.tokens.length, input);
    }
  }
});

test("quoted words still match verbatim and prose still folds in a mixed query", () => {
  const query = parseRecallSearchQuery('"colour centre" organise');
  assert.equal(scoreRecallSearchText(query, "COLOR CENTER organize"), 1 / 3);
  assert.equal(scoreRecallSearchText(query, "colour new centre organize"), 0.9);
  assert.equal(scoreRecallSearchText(query, "Colour\nCentre"), 1);
});

test("bridged n-grams come before ordinary and mixed words, respecting stop words", () => {
  const tokens = normalizeRecallTokenSet("abc 東 京 api漢字123 東 西", ["京"]);
  assert.deepEqual([...tokens], ["東", "東京", "西", "東西", "abc", "api", "漢", "字", "漢字", "123"]);
});

test("a bridge keeps its long component words and a leading mark does not hide the unmarked run", () => {
  const tokens = normalizeRecallTokenSet("start 東京都市区 京 end \u0301東京大阪市");
  assert.ok(tokens.has("東京都市区京"));
  assert.ok(tokens.has("東京都市区"));
  assert.ok(tokens.has("\u0301東京大阪市"));
  assert.ok(tokens.has("東京大阪市"));
});

test("combining marks stay with their script when a mixed word changes scripts", () => {
  const tokens = normalizeRecallTokenSet("api\u0338𠀀\u0301db", [], { minTokenLength: 2 });
  assert.deepEqual([...tokens], ["api\u0338", "𠀀", "\u0301", "𠀀\u0301", "db"]);
});

test("a caller cannot change the shared stop words", () => {
  normalizeRecallTokenSet("lantern", ["lantern"]);
  assert.deepEqual([...normalizeRecallTokenSet("the lantern")], ["lantern"]);
});
