export interface NormalizeRecallTokenOptions {
  minTokenLength?: number;
}

const DEFAULT_RECALL_STOP_WORDS = ["the", "and", "for", "with", "from", "into", "that", "this", "why", "did"];

const UNSEGMENTABLE_RECALL_CHAR =
  /[ーｰ\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Khmer}\p{Script=Lao}\p{Script=Myanmar}]/u;

/** True when `text` holds at least one character of a script written without spaces. */
export function isUnsegmentableRecallChar(text: string): boolean {
  return UNSEGMENTABLE_RECALL_CHAR.test(text);
}

function isRecallCombiningMark(char: string): boolean {
  return /\p{M}/u.test(char);
}

const DEFAULT_RECALL_STOP_WORD_SET: ReadonlySet<string> = new Set(DEFAULT_RECALL_STOP_WORDS);

function buildRecallStopWords(extraStopWords: string[]): ReadonlySet<string> {
  if (extraStopWords.length === 0) return DEFAULT_RECALL_STOP_WORD_SET;
  return new Set([...DEFAULT_RECALL_STOP_WORDS, ...extraStopWords.map((word) => word.toLowerCase())]);
}

function shouldKeepRecallToken(token: string, minTokenLength: number, stopWords: ReadonlySet<string>): boolean {
  if (stopWords.has(token)) return false;
  if (token.length >= minTokenLength) return true;
  const hasNonAsciiCodepoint = [...token].some((ch) => (ch.codePointAt(0) ?? 0) > 0x7f);
  return token.length >= 2 && hasNonAsciiCodepoint && /\p{L}/u.test(token);
}

export function expandUnsegmentableRecallNGrams(segment: string): string[] {
  const chars = [...segment].filter((ch) => /[\p{L}\p{N}\p{M}]/u.test(ch) || isUnsegmentableRecallChar(ch));
  const tokens: string[] = [];
  for (const ch of chars) {
    tokens.push(ch);
  }
  for (const size of [2, 3, 4]) {
    if (chars.length < size) continue;
    for (let index = 0; index <= chars.length - size; index += 1) {
      tokens.push(chars.slice(index, index + size).join(""));
    }
  }
  if (chars.length > 3) {
    tokens.push(chars.join(""));
  }
  return tokens;
}

function addUnsegmentableRecallSegment(tokens: Set<string>, segment: string, stopWords: ReadonlySet<string>): void {
  for (const token of expandUnsegmentableRecallNGrams(segment)) {
    if (!stopWords.has(token)) tokens.add(token);
  }
}

function isUnsegmentableRecallToken(token: string): boolean {
  const chars = [...token].filter((ch) => /[\p{L}\p{N}\p{M}]/u.test(ch) || isUnsegmentableRecallChar(ch));
  return (
    chars.length > 0 &&
    chars.some(isUnsegmentableRecallChar) &&
    chars.every((ch) => isUnsegmentableRecallChar(ch) || isRecallCombiningMark(ch))
  );
}

function addBridgedUnsegmentableRecallSegments(tokens: Set<string>, cleaned: string, stopWords: ReadonlySet<string>): void {
  let segment = "";
  const flushSegment = () => {
    addUnsegmentableRecallSegment(tokens, segment, stopWords);
    segment = "";
  };

  for (const token of cleaned.split(/\s+/)) {
    if (isUnsegmentableRecallToken(token)) {
      segment += token;
    } else {
      flushSegment();
    }
  }
  flushSegment();
}

export function normalizeRecallTokenSet(
  value: string,
  extraStopWords: string[] = [],
  options: NormalizeRecallTokenOptions = {}
): Set<string> {
  const minTokenLength = Math.max(1, Math.floor(options.minTokenLength ?? 3));
  const stopWords = buildRecallStopWords(extraStopWords);
  const cleaned = value
    .toLowerCase()
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}\p{M}\u30fc\uff70]+/gu, " ")
    .trim();
  if (cleaned.length === 0) return new Set();

  const tokens = new Set<string>();
  if (!isUnsegmentableRecallChar(cleaned)) {
    for (const token of cleaned.split(/\s+/)) {
      if (shouldKeepRecallToken(token, minTokenLength, stopWords)) tokens.add(token);
    }
    return tokens;
  }
  addBridgedUnsegmentableRecallSegments(tokens, cleaned, stopWords);
  for (const token of cleaned.split(/\s+/)) {
    if (!token) continue;
    if ([...token].some(isUnsegmentableRecallChar)) {
      let segment = "";
      let unsegmentableSegment = "";
      const flushSegment = () => {
        if (shouldKeepRecallToken(segment, minTokenLength, stopWords)) {
          tokens.add(segment);
        }
        segment = "";
      };
      const flushUnsegmentableSegment = () => {
        addUnsegmentableRecallSegment(tokens, unsegmentableSegment, stopWords);
        unsegmentableSegment = "";
      };
      for (const ch of token) {
        if (!/[\p{L}\p{N}\p{M}]/u.test(ch) && !isUnsegmentableRecallChar(ch)) continue;
        if (isUnsegmentableRecallChar(ch)) {
          flushSegment();
          unsegmentableSegment += ch;
        } else if (isRecallCombiningMark(ch)) {
          if (unsegmentableSegment.length > 0) {
            unsegmentableSegment += ch;
          } else {
            segment += ch;
          }
        } else {
          flushUnsegmentableSegment();
          segment += ch;
        }
      }
      flushUnsegmentableSegment();
      flushSegment();
      continue;
    }
    if (shouldKeepRecallToken(token, minTokenLength, stopWords)) {
      tokens.add(token);
    }
  }
  return tokens;
}

export function normalizeRecallTokens(value: string, extraStopWords: string[] = []): string[] {
  return Array.from(normalizeRecallTokenSet(value, extraStopWords));
}

export function countRecallTokenOverlap(
  queryTokens: Set<string>,
  value: string | undefined,
  extraStopWords: string[] = []
): number {
  if (!value) return 0;
  const tokens = normalizeRecallTokenSet(value, extraStopWords);
  let matches = 0;
  for (const token of queryTokens) {
    if (tokens.has(token)) matches += 1;
  }
  return matches;
}

/*
 * English surface (N1) and lexical (N2) normalization, after the levels in
 * "Encoders Should Read Like BM25" (arXiv 2612.31336). No stemming and no
 * stopword removal (N3+). Used by the recall search path only: the functions
 * above also feed persisted dedup and cue keys, so they are left unchanged.
 */

/** American spelling by British spelling: a closed list, so identifiers are never rewritten by rule. */
const BRITISH_TO_AMERICAN = buildSpellingMap();

function buildSpellingMap(): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const inflect = (british: string, american: string, endings: readonly string[]) => {
    for (const ending of endings) map.set(`${british}${ending}`, `${american}${ending}`);
  };
  for (const stem of [
    "apolog", "author", "categor", "central", "custom", "final", "initial", "maxim", "memor", "minim", "normal",
    "optim", "organ", "priorit", "recogn", "serial", "special", "standard", "summar", "synchron", "token", "util",
    "virtual", "visual",
  ]) {
    for (const ending of ["e", "es", "ed", "ing", "er", "ers", "ation", "ations"]) {
      map.set(`${stem}is${ending}`, `${stem}iz${ending}`);
    }
  }
  for (const stem of ["behavi", "col", "fav", "flav", "harb", "hon", "hum", "lab", "neighb"]) {
    inflect(`${stem}our`, `${stem}or`, ["", "s", "ed", "ing"]);
  }
  inflect("favourite", "favorite", ["", "s"]);
  inflect("catalogue", "catalog", ["", "s"]);
  inflect("programme", "program", ["", "s"]);
  inflect("licence", "license", ["", "s"]);
  inflect("defence", "defense", ["", "s"]);
  inflect("centre", "center", ["", "s"]);
  inflect("metre", "meter", ["", "s"]);
  inflect("analyse", "analyze", ["", "d", "r", "rs"]);
  for (const stem of ["cancel", "label", "model"]) {
    for (const ending of ["ed", "ing"]) map.set(`${stem}l${ending}`, `${stem}${ending}`);
  }
  return map;
}

const AMERICAN_TO_BRITISH = new Map([...BRITISH_TO_AMERICAN].map(([british, american]) => [american, british]));

const ROMAN_NUMERAL = /^[ivxlcdm]+$/;

function normalizeEnglishWord(word: string): string {
  // Only plain words: anything with a digit is an identifier, and short or
  // roman-numeral words ("www", "viii") must not lose letters.
  if (!/^\p{Script=Latin}+$/u.test(word)) return word;
  // Avoid a global replacement per ordinary word when no letter repeats three times.
  if (word.length >= 4 && /(\p{L})\1\1/u.test(word) && !ROMAN_NUMERAL.test(word)) {
    word = word.replace(/(\p{L})\1{2,}/gu, "$1$1");
  }
  return BRITISH_TO_AMERICAN.get(word) ?? word;
}

function normalizeTypography(value: string): string {
  if (!/\P{ASCII}/u.test(value)) return value;
  return value
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    // Accents are stripped from Latin letters only; marks in other scripts carry meaning.
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC");
}

function expandContractions(value: string): string {
  if (!value.includes("'")) return value;
  return value
    .replace(/\bwon't\b/g, "will not")
    .replace(/\bcan't\b/g, "can not")
    .replace(/\bshan't\b/g, "shall not")
    .replace(/(?<=\p{L})n't\b/gu, " not")
    .replace(/\blet's\b/g, "let us")
    .replace(/\b(it|he|she|that|there|here|what|where|who|how)'s\b/g, "$1 is")
    .replace(/(?<=\p{L})'re\b/gu, " are")
    .replace(/(?<=\p{L})'ve\b/gu, " have")
    .replace(/(?<=\p{L})'ll\b/gu, " will")
    .replace(/(?<=\p{L})'d\b/gu, " would")
    .replace(/\bi'm\b/g, "i am")
    .replace(/(?<=\p{L})'s\b/gu, "");
}

/** N1 + N2 normalization of free prose. Apply to queries and documents alike. */
export function normalizeRecallSurface(value: string): string {
  return expandContractions(normalizeTypography(value).toLowerCase())
    .replace(/(?<=\p{L})-(?=\p{L})/gu, " ")
    .replace(/[\p{L}\p{N}\p{M}]+/gu, normalizeEnglishWord);
}

/** A recall query split into quoted phrases, kept verbatim, and normalized prose. */
export interface RecallSearchQuery {
  /** Text between double quotes, never normalized. */
  phrases: string[];
  /** Normalized prose tokens, to match against {@link normalizeRecallSurface} output. */
  tokens: string[];
  /** Tokens of the quoted phrases, unnormalized, to match against raw text. */
  phraseTokens: string[];
  /** One entry per query word: the spellings a raw (unnormalized) index may hold for it. */
  termGroups: string[][];
}

const QUOTED_PHRASE = /"([^"\n]{1,200})"|\u201c([^\u201d\n]{1,200})\u201d/g;

export function parseRecallSearchQuery(query: string, maxTerms = 16): RecallSearchQuery {
  const phrases: string[] = [];
  const prose = query.replace(QUOTED_PHRASE, (match: string, straight?: string, curly?: string) => {
    const phrase = (straight ?? curly ?? "").trim();
    if (!/[\p{L}\p{N}]/u.test(phrase)) return match;
    phrases.push(phrase);
    return " ";
  });
  const tokens = normalizeRecallTokens(normalizeRecallSurface(prose)).slice(0, maxTerms);
  const phraseTokens = normalizeRecallTokens(phrases.join(" ")).slice(0, maxTerms);
  // Phrase words stay searchable as written, for text that holds them apart.
  const termGroups: string[][] = phraseTokens.map((token) => [token]);
  // Split like the index does, but keep apostrophes so contractions stay one word.
  for (const word of prose.split(/[^\p{L}\p{N}\p{M}'\u2019\u30fc\uff70]+/u)) {
    const variants = new Set(normalizeRecallTokens(word));
    for (const token of normalizeRecallTokens(normalizeRecallSurface(word))) {
      variants.add(token);
      const british = AMERICAN_TO_BRITISH.get(token);
      if (british !== undefined) variants.add(british);
    }
    if (variants.size === 0) continue;
    // Unsegmentable scripts expand into n-grams, each of which stays its own term.
    if ([...word].some(isUnsegmentableRecallChar)) termGroups.push(...[...variants].map((token) => [token]));
    else termGroups.push([...variants]);
  }
  // The tokenizer also joins spaced unsegmentable characters; keep those tokens.
  const covered = new Set(termGroups.flat());
  for (const token of normalizeRecallTokens(prose)) if (!covered.has(token)) termGroups.push([token]);
  // Repeated words must not spend the term budget.
  const distinct = new Map(termGroups.map((group) => [[...group].sort().join(" "), group]));
  return { phrases, tokens, phraseTokens, termGroups: [...distinct.values()].slice(0, maxTerms) };
}

const RECALL_WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;

/** A phrase edge may not cut a word in two. Unsegmentable scripts have no word boundaries. */
function isPhraseBoundary(outside: string | undefined, edge: string | undefined): boolean {
  if (outside === undefined || edge === undefined) return true;
  if (isUnsegmentableRecallChar(outside) || isUnsegmentableRecallChar(edge)) return true;
  return !(RECALL_WORD_CHAR.test(outside) && RECALL_WORD_CHAR.test(edge));
}

function containsPhrase(haystack: string, phrase: string): boolean {
  for (let at = haystack.indexOf(phrase); at !== -1; at = haystack.indexOf(phrase, at + 1)) {
    const end = at + phrase.length;
    if (isPhraseBoundary(haystack[at - 1], phrase[0]) && isPhraseBoundary(haystack[end], phrase[phrase.length - 1])) {
      return true;
    }
  }
  return false;
}

/** Ceiling for text that holds a quoted phrase's words but not the phrase. */
const PARTIAL_PHRASE_SCORE = 0.9;

function collapseForPhraseMatch(value: string): string {
  return value.toLowerCase().normalize("NFC").replace(/\s+/g, " ");
}

function countProseOverlap(tokens: string[], text: string): number {
  const remaining = new Set(tokens);
  // With ASCII and no apostrophes, surface normalization acts independently on
  // each word. Hyphens are already token boundaries. Fold each distinct word
  // once, without rebuilding the whole document and tokenizing it again.
  if (/[^\x00-\x7f]|'/.test(text)) {
    return countRecallTokenOverlap(remaining, normalizeRecallSurface(text));
  }
  const words = new Set(text.toLowerCase().match(/[a-z0-9]+/g));
  const total = remaining.size;
  for (const word of words) {
    const token = normalizeEnglishWord(word);
    if (token.length >= 3 && !DEFAULT_RECALL_STOP_WORD_SET.has(token)) {
      remaining.delete(token);
      if (!remaining.size) break;
    }
  }
  return total - remaining.size;
}

/**
 * Lexical score of `text` in [0, 1]. A verbatim quoted phrase (case- and
 * whitespace-insensitive) is a full match; otherwise the share of query tokens
 * found, prose tokens through normalization and phrase tokens as written.
 */
export function scoreRecallSearchText(query: RecallSearchQuery, text: string): number {
  if (query.phrases.length > 0) {
    const haystack = collapseForPhraseMatch(text);
    if (query.phrases.some((phrase) => containsPhrase(haystack, collapseForPhraseMatch(phrase)))) return 1;
  }
  const total = query.tokens.length + query.phraseTokens.length;
  if (total === 0) return 0;
  const prose = query.tokens.length > 0 ? countProseOverlap(query.tokens, text) : 0;
  const raw = query.phraseTokens.length > 0 ? countRecallTokenOverlap(new Set(query.phraseTokens), text) : 0;
  const score = (prose + raw) / total;
  return query.phrases.length > 0 ? Math.min(score, PARTIAL_PHRASE_SCORE) : score;
}
