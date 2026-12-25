import assert from "node:assert/strict";
import test from "node:test";
import { normalizeRecallTokenSet } from "./recall-tokenization.js";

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

test("a caller cannot change the shared stop words", () => {
  normalizeRecallTokenSet("lantern", ["lantern"]);
  assert.deepEqual([...normalizeRecallTokenSet("the lantern")], ["lantern"]);
});
