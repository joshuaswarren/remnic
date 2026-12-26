/**
 * LCM archive search / session-metadata benchmark.
 *
 * Both arms answer the same read workload against the same seeded archive:
 *
 *   - `legacy`: the previous per-call flow verbatim — `db.prepare` for the
 *     FTS snippet/content statement on every pass, `db.prepare` again for the
 *     seed-body lookup and the expansion pass, and fresh prepares for every
 *     session bookkeeping query (max turn, leaf-summary end, unsummarized
 *     tail reads, message counts).
 *
 *   - `prepared`: `LcmArchive` — every statement is compiled once per archive
 *     and reused, and the query front end tokenizes the raw query once for
 *     both the MATCH expression and the expansion-term vocabulary.
 *
 * Rounds interleave legacy / prepared / prepared / legacy (ABBA) so corpus
 * warmth and clock drift land on both sides evenly. Every round asserts the
 * two arms return identical results — a faster search that reads different
 * rows is not a win.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-lcm-search.ts
 *        [--msgs=N] [--reps=N] [--label=NAME]
 */
import assert from "node:assert/strict";
import process from "node:process";

import { LcmArchive, type LcmSearchResult, type LcmSearchWithContentResult } from "../src/lcm/archive.js";
import {
  FTS_BM25_TWO_PASS_SEED_HITS,
  FTS_NON_WORD,
  buildSecondPassFtsQuery,
  extractRareNonQueryTermsFromHitBodies,
  mergeTwoPassRankedResults,
} from "../src/lcm/fts-bm25-two-pass.js";
import { applyLcmSchema } from "../src/lcm/schema.js";
import { type BetterSqlite3Database, openBetterSqlite3 } from "../src/runtime/better-sqlite.js";

interface Options {
  msgs: number;
  reps: number;
  label: string;
}

function positiveInt(name: string, value: string | undefined, max: number): number {
  if (value === undefined || value === "") throw new Error(`--${name} needs a value`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`--${name} must be an integer from 1 to ${max}, got "${value}"`);
  }
  return parsed;
}

function parseOptions(argv: string[]): Options {
  const options: Options = { msgs: 12_000, reps: 20, label: "run" };
  for (const arg of argv) {
    const [key, ...rest] = arg.replace(/^--/, "").split("=");
    const value = rest.join("=");
    if (key === "msgs") options.msgs = positiveInt(key, value, 2_000_000);
    else if (key === "reps") options.reps = positiveInt(key, value, 10_000);
    else if (key === "label") {
      if (value === "") throw new Error("--label needs a value");
      options.label = value;
    } else throw new Error(`unknown option --${key}`);
  }
  return options;
}

function now(): bigint {
  return process.hrtime.bigint();
}

function msSince(start: bigint): number {
  return Number(now() - start) / 1e6;
}

// ---------------------------------------------------------------------------
// Legacy arm: the pre-change per-call flow, verbatim.
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "have", "has", "had", "do", "does", "did", "will", "would", "could",
  "should", "may", "might", "shall", "can", "to", "of", "in", "for",
  "on", "with", "at", "by", "from", "as", "into", "about", "between",
  "through", "during", "before", "after", "and", "but", "or", "nor",
  "not", "so", "if", "then", "than", "that", "this", "it", "its",
  "what", "which", "who", "whom", "how", "when", "where", "why",
  "all", "each", "every", "both", "few", "more", "most", "other",
  "some", "such", "no", "only", "own", "same", "just", "very",
  "my", "your", "his", "her", "our", "their", "me", "him", "us", "them",
  "i", "you", "he", "she", "we", "they",
]);

function legacySanitizeFtsQuery(raw: string): string {
  const words = raw
    .replace(FTS_NON_WORD, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w.toLowerCase()));
  if (words.length === 0) {
    const allWords = raw.replace(FTS_NON_WORD, " ").split(/\s+/).filter((w) => w.length > 1);
    if (allWords.length === 0) return "";
    return allWords.map((w) => `"${w}"`).join(" OR ");
  }
  return words.map((w) => `"${w}"`).join(" OR ");
}

function legacyQueryTermsLower(raw: string): Set<string> {
  return new Set(
    raw
      .replace(FTS_NON_WORD, " ")
      .split(/\s+/)
      .filter((w) => w.length > 1 && !STOPWORDS.has(w.toLowerCase()))
      .map((w) => w.toLowerCase()),
  );
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

type LegacySnippetRow = {
  id: number;
  turn_index: number;
  role: string;
  snippet: string;
  session_id: string;
  rank: number;
};

function legacySnippetRows(
  db: BetterSqlite3Database,
  ftsQuery: string,
  limit: number,
  sessionId?: string,
): LegacySnippetRow[] {
  let sql: string;
  const params: unknown[] = [ftsQuery];
  if (sessionId) {
    sql = `
      SELECT m.id, m.turn_index, m.role, snippet(lcm_messages_fts, 0, '>>>', '<<<', '...', 48) as snippet,
             m.session_id, rank
      FROM lcm_messages_fts f
      JOIN lcm_messages m ON m.id = f.rowid
      WHERE lcm_messages_fts MATCH ?
        AND m.session_id = ?
      ORDER BY rank
      LIMIT ?
    `;
    params.push(sessionId, limit);
  } else {
    sql = `
      SELECT m.id, m.turn_index, m.role, snippet(lcm_messages_fts, 0, '>>>', '<<<', '...', 48) as snippet,
             m.session_id, rank
      FROM lcm_messages_fts f
      JOIN lcm_messages m ON m.id = f.rowid
      WHERE lcm_messages_fts MATCH ?
      ORDER BY rank
      LIMIT ?
    `;
    params.push(limit);
  }
  // SAFETY: the statement selects the FTS snippet row shape the legacy search consumed.
  return db.prepare(sql).all(...params) as LegacySnippetRow[];
}

function legacyBodiesByIds(db: BetterSqlite3Database, ids: readonly number[]): string[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(", ");
  // SAFETY: the statement selects only `id` and `content` from lcm_messages.
  const rows = db
    .prepare(`SELECT id, content FROM lcm_messages WHERE id IN (${placeholders})`)
    .all(...ids) as Array<{ id: number; content: string }>;
  const byId = new Map(rows.map((r) => [r.id, r.content] as const));
  return ids.map((id) => byId.get(id) ?? "");
}

/** The previous `search()` flow: per-call prepares on every pass. */
function legacySearch(
  db: BetterSqlite3Database,
  query: string,
  limit: number,
  sessionId?: string,
) {
  const ftsQuery = legacySanitizeFtsQuery(query);
  if (!ftsQuery) return [];
  const cappedLimit = Math.min(100, Math.max(0, Math.floor(limit)));
  if (cappedLimit === 0) return [];
  const queryTermsLower = legacyQueryTermsLower(query);
  const firstPassLimit = Math.min(100, Math.max(cappedLimit, FTS_BM25_TWO_PASS_SEED_HITS));
  const firstPass = legacySnippetRows(db, ftsQuery, firstPassLimit, sessionId);

  const seedRows = firstPass.slice(0, FTS_BM25_TWO_PASS_SEED_HITS);
  const bodies = legacyBodiesByIds(db, seedRows.map((r) => r.id));
  const expansionTerms = extractRareNonQueryTermsFromHitBodies(bodies, queryTermsLower, STOPWORDS);
  const expansionQuery = buildSecondPassFtsQuery(expansionTerms);
  const secondPass = expansionQuery
    ? legacySnippetRows(db, expansionQuery, cappedLimit, sessionId)
    : [];
  const merged = mergeTwoPassRankedResults(firstPass, secondPass, cappedLimit);
  return merged.map((r) => ({
    turn_index: r.turn_index,
    role: r.role,
    snippet: r.snippet,
    session_id: r.session_id,
    score: -r.rank,
  }));
}

/** Legacy `extractExcerpt`, verbatim. */
function legacyExtractExcerpt(content: string, queryWords: string[], excerptChars: number, fallbackWords: string[] = []): string {
  if (content.length <= excerptChars) return content;
  const contentLower = content.toLowerCase();
  let bestPos = -1;
  for (const words of [queryWords, fallbackWords]) {
    for (const word of words) {
      const pos = contentLower.indexOf(word);
      if (pos !== -1 && (bestPos === -1 || pos < bestPos)) bestPos = pos;
    }
    if (bestPos !== -1) break;
  }
  if (bestPos === -1) return content.slice(0, excerptChars) + "...";
  const halfWindow = Math.floor(excerptChars / 2);
  let start = Math.max(0, bestPos - halfWindow);
  let end = Math.min(content.length, start + excerptChars);
  if (end === content.length) start = Math.max(0, end - excerptChars);
  if (start > 0) {
    const sentenceStart = content.lastIndexOf(". ", start);
    if (sentenceStart !== -1 && start - sentenceStart < 200) start = sentenceStart + 2;
  }
  if (end < content.length) {
    const sentenceEnd = content.indexOf(". ", end - 1);
    if (sentenceEnd !== -1 && sentenceEnd - end < 200) end = sentenceEnd + 1;
  }
  return (start > 0 ? "..." : "") + content.slice(start, end) + (end < content.length ? "..." : "");
}

type LegacyContentRow = {
  id: number;
  turn_index: number;
  role: string;
  content: string;
  session_id: string;
  rank: number;
};

/** The previous `searchWithContent()` flow: per-call prepares, plus the extra query tokenize. */
function legacySearchWithContent(
  db: BetterSqlite3Database,
  query: string,
  limit: number,
  sessionId?: string,
  excerptChars = 1000,
) {
  const ftsQuery = legacySanitizeFtsQuery(query);
  if (!ftsQuery) return [];
  const cappedLimit = Math.min(100, Math.max(0, Math.floor(limit)));
  if (cappedLimit === 0) return [];
  const queryWords = query
    .replace(FTS_NON_WORD, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w.toLowerCase()))
    .map((w) => w.toLowerCase());

  let sql: string;
  const params: unknown[] = [ftsQuery];
  if (sessionId) {
    sql = `
      SELECT m.id, m.turn_index, m.role, m.content, m.session_id, rank
      FROM lcm_messages_fts f
      JOIN lcm_messages m ON m.id = f.rowid
      WHERE lcm_messages_fts MATCH ?
        AND m.session_id = ?
      ORDER BY rank
      LIMIT ?
    `;
    params.push(sessionId, cappedLimit);
  } else {
    sql = `
      SELECT m.id, m.turn_index, m.role, m.content, m.session_id, rank
      FROM lcm_messages_fts f
      JOIN lcm_messages m ON m.id = f.rowid
      WHERE lcm_messages_fts MATCH ?
      ORDER BY rank
      LIMIT ?
    `;
    params.push(cappedLimit);
  }
  const firstPassLimit = Math.min(100, Math.max(cappedLimit, FTS_BM25_TWO_PASS_SEED_HITS));
  params[params.length - 1] = firstPassLimit;
  // SAFETY: each SELECT branch above projects `id, turn_index, role, content, session_id, rank`.
  const rows = db.prepare(sql).all(...params) as LegacyContentRow[];

  const queryTermsLower = new Set(queryWords);
  const seedRows = rows.slice(0, FTS_BM25_TWO_PASS_SEED_HITS);
  const bodies = seedRows.map((r) => r.content);
  const expansionTerms = extractRareNonQueryTermsFromHitBodies(bodies, queryTermsLower, STOPWORDS);
  const expansionQuery = buildSecondPassFtsQuery(expansionTerms);
  // SAFETY: the expansion pass re-binds the same SELECT, so its rows keep the LegacyContentRow columns.
  const secondPass = expansionQuery
    ? (db.prepare(sql).all(expansionQuery, ...params.slice(1, -1), cappedLimit) as LegacyContentRow[])
    : [];
  const merged = mergeTwoPassRankedResults(rows, secondPass, cappedLimit);

  const seen = new Set<number>();
  const results: LcmSearchWithContentResult[] = [];
  for (const r of merged) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    results.push({
      id: r.id,
      turn_index: r.turn_index,
      role: r.role,
      content: legacyExtractExcerpt(r.content, queryWords, excerptChars, expansionTerms),
      session_id: r.session_id,
      score: -r.rank,
    });
  }
  return results;
}

/** The previous session bookkeeping reads: one fresh prepare per call each. */
function legacySessionMeta(db: BetterSqlite3Database, sessionId: string, limit: number) {
  // SAFETY: MAX over one session's rows returns one row whose `max_turn` is NULL when none match.
  const maxTurn = (
    db
      .prepare("SELECT MAX(turn_index) as max_turn FROM lcm_messages WHERE session_id = ?")
      .get(sessionId) as { max_turn: number | null } | undefined
  )?.max_turn ?? -1;
  // SAFETY: MAX over one session's leaf summaries returns one row with a nullable `last_end`.
  const lastEnd = (
    db
      .prepare(
        "SELECT MAX(msg_end) as last_end FROM lcm_summary_nodes WHERE session_id = ? AND depth = 0",
      )
      .get(sessionId) as { last_end: number | null } | undefined
  )?.last_end ?? -1;
  const unsummarized = db
    .prepare(
      "SELECT * FROM lcm_messages WHERE session_id = ? AND turn_index > ? ORDER BY turn_index, id LIMIT ?",
    )
    .all(sessionId, lastEnd, limit);
  // SAFETY: COUNT(*) over the filtered session rows returns one row carrying a numeric `n`.
  const unsummarizedCount = (
    db
      .prepare("SELECT COUNT(*) as n FROM lcm_messages WHERE session_id = ? AND turn_index > ?")
      .get(sessionId, lastEnd) as { n: number }
  ).n;
  // SAFETY: COUNT(*) over one session returns one row carrying a numeric `cnt`.
  const count = (
    db
      .prepare("SELECT COUNT(*) as cnt FROM lcm_messages WHERE session_id = ?")
      .get(sessionId) as { cnt: number }
  ).cnt;
  return { maxTurn, unsummarized: unsummarized.length, unsummarizedCount, count };
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const VOCAB = [
  "hydrazine", "orbital", "insertion", "planning", "ledger", "session",
  "compaction", "recall", "memory", "window", "verify", "bench", "token",
  "draft", "merge", "vector", "archive", "summary", "context", "turn",
];

function seeded(db: BetterSqlite3Database, msgs: number): LcmArchive {
  const archive = new LcmArchive(db);
  const sessions = ["s-alpha", "s-beta", "s-gamma", "s-delta"];
  const perSession = Math.ceil(msgs / sessions.length);
  for (const sessionId of sessions) {
    archive.appendMessages(
      sessionId,
      Array.from({ length: perSession }, (_, i) => {
        const a = VOCAB[(i * 7 + sessionId.length) % VOCAB.length]!;
        const b = VOCAB[(i * 11 + 3) % VOCAB.length]!;
        const c = VOCAB[(i * 13 + 7) % VOCAB.length]!;
        return {
          turnIndex: i,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `turn ${i}: the ${a} ${b} discussion covered ${c} and follow-up ${a} details`,
        };
      }),
    );
  }
  return archive;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): void {
  const options = parseOptions(process.argv.slice(2));
  const db = openBetterSqlite3(":memory:");
  applyLcmSchema(db);
  const archive = seeded(db, options.msgs);
  console.log(`corpus: ${archive.getTotalMessageCount()} messages across 4 sessions`);

  const query = "hydrazine orbital insertion planning";
  const sessionId = "s-alpha";
  const metaLimit = 16;

  const legacyTurn = () => ({
    hits: legacySearch(db, query, 10, sessionId),
    content: legacySearchWithContent(db, query, 5, sessionId),
    meta: legacySessionMeta(db, sessionId, metaLimit),
  });
  const preparedTurn = () => ({
    hits: archive.search(query, 10, sessionId),
    content: archive.searchWithContent(query, 5, sessionId),
    meta: {
      maxTurn: archive.getMaxTurnIndex(sessionId),
      unsummarized: archive.getUnsummarizedMessages(sessionId, metaLimit).length,
      unsummarizedCount: archive.countUnsummarizedMessages(sessionId),
      count: archive.getMessageCount(sessionId),
    },
  });

  // Warmup + parity gate.
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(preparedTurn(), legacyTurn(), "arm results diverge before timing");
  }

  const legacyMs: number[] = [];
  const preparedMs: number[] = [];
  for (let rep = 0; rep < options.reps; rep += 1) {
    let t0 = now();
    const l1 = legacyTurn();
    legacyMs.push(msSince(t0));
    t0 = now();
    const p1 = preparedTurn();
    preparedMs.push(msSince(t0));
    t0 = now();
    const p2 = preparedTurn();
    preparedMs.push(msSince(t0));
    t0 = now();
    const l2 = legacyTurn();
    legacyMs.push(msSince(t0));
    assert.deepEqual(p1, l1, `legacy/prepared diverged on rep ${rep}`);
    assert.deepEqual(p2, l2, `legacy/prepared diverged on rep ${rep} (B side)`);
  }

  const median = (xs: number[]) => {
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)]!;
  };
  const lMed = median(legacyMs);
  const pMed = median(preparedMs);
  const speedup = lMed / pMed;
  console.log(`[${options.label}] legacy median: ${lMed.toFixed(3)} ms/turn`);
  console.log(`[${options.label}] prepared median: ${pMed.toFixed(3)} ms/turn`);
  console.log(`[${options.label}] speedup: ${speedup.toFixed(2)}x`);
}

main();
