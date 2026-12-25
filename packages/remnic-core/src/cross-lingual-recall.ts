/**
 * Cross-lingual recall planner (issue #2197).
 *
 * Lexical tiers (BM25/FTS) match on shared surface tokens, so a query whose
 * dominant script differs from the corpus's cannot retrieve lexically — an
 * English query never token-overlaps a Japanese fact. When the planner
 * detects that mismatch it leans on the vector tier (the embedding-fallback
 * supplement in the recall search pipeline), and when NO vector tier exists
 * it emits a {@link SearchDegradation} so "no results" stays distinguishable
 * from "cross-script query, vectors unavailable" (rule 34).
 *
 * The write-time half is a dominant-script hint stamped into frontmatter
 * `language` by `StorageManager.writeMemory` (ISO 15924 script codes);
 * legacy files without the field simply do not vote for the corpus script.
 */

import type { MemoryFile } from "./types.js";
import type { SearchDegradation } from "./search/port.js";

type CorpusLanguageStorage = {
  dir: string;
  readAllMemories: () => Promise<MemoryFile[]>;
  /** Bounded windowed read; when present the sample reads only what it needs. */
  readMemoriesWindow?: (options: { maxMemories: number; reuseUnchanged: boolean }) => Promise<{ memories: MemoryFile[] }>;
  getCorpusScanVersion: () => string;
};

/** Script classes the cheap detector can distinguish. ISO 15924 codes. */
export type LanguageHint =
  | "latn"
  | "jpan"
  | "kore"
  | "hani"
  | "cyrl"
  | "grek"
  | "arab"
  | "hebr"
  | "thai"
  | "deva";

/** Inclusive codepoint ranges per script class. `kana` folds into `jpan` at detection. */
const SCRIPT_RANGES: ReadonlyArray<readonly [LanguageHint | "kana", number, number]> = [
  ["latn", 0x41, 0x5a],
  ["latn", 0x61, 0x7a],
  ["latn", 0xc0, 0x24f],
  ["grek", 0x370, 0x3ff],
  ["cyrl", 0x400, 0x4ff],
  ["cyrl", 0x500, 0x52f],
  ["hebr", 0x590, 0x5ff],
  ["arab", 0x600, 0x6ff],
  ["arab", 0x750, 0x77f],
  ["deva", 0x900, 0x97f],
  ["thai", 0xe00, 0xe7f],
  ["kore", 0x1100, 0x11ff],
  ["latn", 0x1e00, 0x1eff],
  ["kana", 0x3040, 0x309f],
  ["kana", 0x30a0, 0x30ff],
  ["kana", 0x31f0, 0x31ff],
  ["hani", 0x3400, 0x4dbf],
  ["hani", 0x4e00, 0x9fff],
  ["kore", 0xac00, 0xd7a3],
  ["kana", 0xff66, 0xff9d],
];

/**
 * Dominant-script hint for a text. Codepoint-range counting (no regex):
 * kana anywhere maps to `jpan` — kana is unique to Japanese and disambiguates
 * it from `hani` (Chinese, or kanji-only Japanese). Returns `undefined` when
 * the text contains no lettered script class.
 */
export function detectLanguageHint(text: string): LanguageHint | undefined {
  const counts = new Map<LanguageHint | "kana", number>();
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    for (const [script, low, high] of SCRIPT_RANGES) {
      if (code < low) break;
      if (code <= high) {
        counts.set(script, (counts.get(script) ?? 0) + 1);
        break;
      }
    }
  }
  // SCRIPT_RANGES is sorted by start codepoint, so `break` on the first
  // range starting past the codepoint is exact — one range test per char.
  if (counts.has("kana")) return "jpan";
  let best: LanguageHint | undefined;
  let bestCount = 0;
  for (const [script, count] of counts) {
    if (script === "kana") continue;
    if (count > bestCount) {
      best = script;
      bestCount = count;
    }
  }
  return best;
}

/** Dominant hint over a corpus sample; `undefined` entries (legacy files) never vote. */
export function corpusDominantLanguage(
  hints: Iterable<string | undefined>,
): LanguageHint | undefined {
  const counts = new Map<string, number>();
  for (const hint of hints) {
    if (hint === undefined || hint === "") continue;
    counts.set(hint, (counts.get(hint) ?? 0) + 1);
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [hint, count] of counts) {
    if (count > bestCount) {
      best = hint;
      bestCount = count;
    }
  }
  return best as LanguageHint | undefined;
}

/** Planner decision for one recall query. */
export interface CrossScriptPlan {
  queryLanguage: LanguageHint | undefined;
  corpusLanguage: LanguageHint | undefined;
  /** True when both hints resolved and differ — lexical tiers cannot serve this query. */
  crossScript: boolean;
  /** Emitted when `crossScript` is true and no vector tier can compensate. */
  degradation?: SearchDegradation;
}

/**
 * Pure planner core: compare query/corpus hints and, on a mismatch without a
 * vector tier, build the visible degradation signal.
 */
export function planCrossScript(input: {
  queryLanguage: LanguageHint | undefined;
  corpusLanguage: LanguageHint | undefined;
  vectorTierAvailable: boolean;
}): CrossScriptPlan {
  const crossScript =
    input.queryLanguage !== undefined &&
    input.corpusLanguage !== undefined &&
    input.queryLanguage !== input.corpusLanguage;
  return {
    queryLanguage: input.queryLanguage,
    corpusLanguage: input.corpusLanguage,
    crossScript,
    degradation:
      crossScript && !input.vectorTierAvailable
        ? {
            backend: "qmd",
            code: "vector_tier_unavailable",
            detail:
              `cross-script query (${input.queryLanguage}) over a ${input.corpusLanguage} corpus: ` +
              "lexical recall cannot match across scripts — enable a multilingual embedding model " +
              "(embedding fallback) so the vector tier can serve it",
          }
        : undefined,
  };
}

/** Corpus sample cap: dominant script stabilizes well below the full corpus. */
const CORPUS_SAMPLE_CAP = 500;

/**
 * A known corpus language is sampled again at most this often. Every write moves the
 * scan version, and each sample lists every memory path in the store.
 */
export const CORPUS_LANGUAGE_RESAMPLE_MS = 5 * 60_000;

/** Memoized dominant corpus language per storage dir. */
const corpusLanguageCache = new Map<
  string,
  { version: string; language: LanguageHint | undefined; sampledAt: number }
>();

/** One in-flight corpus refresh per dir; a second caller during a refresh reuses it. */
const corpusLanguageRefreshInFlight = new Map<string, Promise<void>>();

/** Read only what the sample needs when the storage offers a bounded windowed read. */
async function readCorpusLanguageSample(storage: CorpusLanguageStorage): Promise<MemoryFile[]> {
  if (storage.readMemoriesWindow) {
    return (await storage.readMemoriesWindow({ maxMemories: CORPUS_SAMPLE_CAP, reuseUnchanged: true })).memories;
  }
  return storage.readAllMemories();
}

/**
 * Re-sample the corpus and update the cache for `version`. Failures are
 * swallowed (the stale entry stays and a later call retries); the single-flight
 * slot is always released so a failed refresh never wedges the next one.
 */
function refreshCorpusLanguage(storage: CorpusLanguageStorage, version: string, now: number): Promise<void> {
  const existing = corpusLanguageRefreshInFlight.get(storage.dir);
  if (existing) return existing;
  const refresh = (async () => {
    try {
      const memories = await readCorpusLanguageSample(storage);
      const language = corpusDominantLanguage(
        memories.slice(0, CORPUS_SAMPLE_CAP).map((memory: MemoryFile) => memory.frontmatter.language),
      );
      if (corpusLanguageCache.size > 8) corpusLanguageCache.clear();
      corpusLanguageCache.set(storage.dir, { version, language, sampledAt: now });
    } catch {
      // A failed sample keeps the stale entry; the next stale call retries.
    } finally {
      // Single-flight guarantees the slot can only hold this refresh here.
      corpusLanguageRefreshInFlight.delete(storage.dir);
    }
  })();
  corpusLanguageRefreshInFlight.set(storage.dir, refresh);
  return refresh;
}

/**
 * Wait for a current language sample. For startup, where nobody is blocked:
 * until a sample exists, a recall skips its cross-script plan.
 */
export async function warmCorpusLanguage(storage: CorpusLanguageStorage, now: number = Date.now()): Promise<void> {
  const version = storage.getCorpusScanVersion();
  if (corpusLanguageCache.get(storage.dir)?.version === version) return;
  await refreshCorpusLanguage(storage, version, now);
}

/**
 * Dominant corpus language for a storage manager, sampled from the newest
 * frontmatter `language` hints. NEVER blocks recall on a corpus read: a fresh
 * cache entry answers from the cache; a stale or missing entry answers
 * immediately (the stale language, or `undefined` = plan skipped) while ONE
 * single-flight refresh per dir re-samples in the background. An entry is
 * stale when the corpus changed and {@link CORPUS_LANGUAGE_RESAMPLE_MS} has
 * passed; a corpus with no known language yet is sampled after any change.
 * Read failures degrade to `undefined` — never break recall.
 */
export async function dominantCorpusLanguage(
  storage: CorpusLanguageStorage,
  now: number = Date.now(),
): Promise<LanguageHint | undefined> {
  try {
    const version = storage.getCorpusScanVersion();
    const cached = corpusLanguageCache.get(storage.dir);
    if (cached?.version === version) return cached.language;
    if (cached?.language !== undefined && now - cached.sampledAt < CORPUS_LANGUAGE_RESAMPLE_MS) return cached.language;
    void refreshCorpusLanguage(storage, version, now);
    return cached?.language;
  } catch {
    return undefined;
  }
}
