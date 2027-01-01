/**
 * Builds the seeded LCM archive pinned by teardown #10 and compares the two
 * scoped FTS ranking statements from either side of #4280.
 *
 * The measured unit is candidate rows, not time. `archiveMatchRows` and
 * `scopedMatchRows` count the original user query's MATCH rows.
 * `candidateRows*UpperBound` count each statement's rank-input candidate rows
 * across both BM25 passes. For the pre-#4280 native-`rank` statement this is
 * an archive-wide worst-case upper bound, not a measured scan count: FTS5 owns
 * the rank order and `LIMIT` can stop once enough rows survive the session
 * filter. For the replacement's explicit-BM25 statement it is the exact input
 * to SQLite's temporary sorter, because only scoped rows are scored there.
 *
 * stdout is canonical JSON only. It repeats exactly for the pinned corpus,
 * queries, SQLite library and receipt schema.
 */
import Database from "better-sqlite3";
import {
  FTS_BM25_TWO_PASS_SEED_HITS,
  buildSecondPassFtsQuery,
  extractRareNonQueryTermsFromHitBodies,
  mergeTwoPassRankedResults,
} from "../../../packages/remnic-core/src/lcm/fts-bm25-two-pass.js";
import {
  REQUIRED_DEPENDENCIES,
  receiptProblems,
} from "./validate-receipt.mjs";

const SEED = 20261230;
const CORPUS_MESSAGES = 32768;
const SESSIONS = 256;
const QUERIES_PER_SCOPE = 20;
const TOP_K = 10;
const MESSAGES_PER_SESSION = CORPUS_MESSAGES / SESSIONS;
const QUERY_SLOT_COUNT = 3;

const SESSION_SCOPES = ["archive", "s-0", "s-3", "s-00", "s-a7"] as const;
type SessionScope = (typeof SESSION_SCOPES)[number];

type Scope = {
  id: SessionScope;
  kind: "archive" | "prefix" | "exact";
};

const SCOPES: readonly Scope[] = [
  { id: "archive", kind: "archive" },
  { id: "s-0", kind: "prefix" },
  { id: "s-3", kind: "prefix" },
  { id: "s-00", kind: "prefix" },
  { id: "s-a7", kind: "exact" },
];

type Hit = {
  id: number;
  turn_index: number;
  role: string;
  content: string;
  session_id: string;
  rank: number;
};

type AnalyzedQuery = {
  match: string;
  contentWords: string[];
};

type ScopePredicate = {
  sql: string;
  params: string[];
};

type CountStatements = {
  archive: string;
  scoped: string;
  params: string[];
};

type Measurement = {
  beforeStatement: Database.Statement;
  afterStatement: Database.Statement;
  beforeCandidateRows: "archive" | "scoped";
  afterCandidateRows: "archive" | "scoped";
  searchParams: readonly string[];
  countArchive: (ftsQuery: string) => number;
  countScoped: (ftsQuery: string) => number;
};

type ComparisonResult = {
  identical: boolean;
  headMoves: number;
  archiveMatchRows: number;
  scopedMatchRows: number;
  candidateRowsBeforeUpperBound: number;
  candidateRowsAfterUpperBound: number;
};

/** Splitmix-style deterministic noise; the teardown never reads the clock. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(values: readonly T[], random: () => number): T[] {
  const copy = [...values];
  for (let index = copy.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other]!, copy[index]!];
  }
  return copy;
}

const queryTerms = shuffled(
  Array.from({ length: 40 }, (_, index) => `vocab${index.toString(36).padStart(2, "0")}`),
  mulberry32(SEED),
).slice(0, QUERIES_PER_SCOPE);

/** The bench uses one-token content queries; the analyzer shape still mirrors production. */
function analyzeQuery(query: string): AnalyzedQuery {
  const words = query.split(/\s+/).filter((word) => word.length > 1);
  return {
    match: words.map((word) => `"${word}"`).join(" OR "),
    contentWords: words.map((word) => word.toLowerCase()),
  };
}

function sessionId(index: number): string {
  return `s-${index.toString(16).padStart(2, "0")}`;
}

function fillerToken(index: number): string {
  return `filler${index.toString(36).padStart(2, "0")}`;
}

function buildCorpus(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE lcm_messages (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id    TEXT NOT NULL,
      turn_index    INTEGER NOT NULL,
      role          TEXT NOT NULL,
      content       TEXT NOT NULL,
      token_count   INTEGER NOT NULL,
      created_at    TEXT NOT NULL,
      metadata      TEXT
    );
    CREATE INDEX idx_lcm_messages_session ON lcm_messages(session_id, turn_index);
    CREATE VIRTUAL TABLE lcm_messages_fts USING fts5(
      content,
      content=lcm_messages,
      content_rowid=id
    );
  `);

  const insertMessage = db.prepare(`
    INSERT INTO lcm_messages(session_id, turn_index, role, content, token_count, created_at, metadata)
    VALUES (?, ?, ?, ?, ?, ?, NULL)
  `);
  const insertFts = db.prepare("INSERT INTO lcm_messages_fts(rowid, content) VALUES (?, ?)");

  // Every session receives the same multiset of query-term slots, shuffled by a
  // session-seeded stream. Three slots per message give every one of the 20
  // queries double-digit first-pass hits even in a one-session scope, while
  // collisions and filler-length variation leave BM25 ties and non-ties to compare.
  const slotsPerTerm = Math.floor((MESSAGES_PER_SESSION * QUERY_SLOT_COUNT) / queryTerms.length);
  const extraSlots = MESSAGES_PER_SESSION * QUERY_SLOT_COUNT - slotsPerTerm * queryTerms.length;
  const termSlots = queryTerms.flatMap((term, index) =>
    Array.from({ length: slotsPerTerm + (index < extraSlots ? 1 : 0) }, () => term),
  );

  const populate = db.transaction(() => {
    for (let sessionIndex = 0; sessionIndex < SESSIONS; sessionIndex++) {
      const random = mulberry32((SEED ^ Math.imul(sessionIndex + 1, 0x9e3779b9)) >>> 0);
      const slots = shuffled(termSlots, random);
      const hexSession = sessionIndex.toString(16).padStart(2, "0");
      for (let turn = 0; turn < MESSAGES_PER_SESSION; turn++) {
        const terms = slots.slice(turn * QUERY_SLOT_COUNT, (turn + 1) * QUERY_SLOT_COUNT);
        const repeated = terms.flatMap((term, termIndex) => {
          const copies = (turn + sessionIndex + termIndex) % 5 === 0 ? 2 : 1;
          return Array.from({ length: copies }, () => term);
        });
        const fillerCount = 7 + ((turn * 3 + sessionIndex) % 8);
        const filler = Array.from({ length: fillerCount }, (_, index) =>
          fillerToken(Math.floor(random() * 1024)),
        );
        const unique = `u${hexSession}${turn.toString(16).padStart(2, "0")}`;
        const content = [...repeated, ...filler, unique].join(" ");
        const result = insertMessage.run(
          sessionId(sessionIndex),
          turn,
          turn % 2 === 0 ? "user" : "assistant",
          content,
          content.split(" ").length,
          "2026-12-30T00:00:00.000Z",
        );
        insertFts.run(Number(result.lastInsertRowid), content);
      }
    }
  });
  populate();
  db.exec("INSERT INTO lcm_messages_fts(lcm_messages_fts) VALUES ('optimize'); ANALYZE");
  return db;
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function scopePredicate(scope: Scope): ScopePredicate {
  if (scope.kind === "archive") return { sql: "", params: [] };
  if (scope.kind === "exact") return { sql: " AND m.session_id = ?", params: [scope.id] };
  return { sql: " AND m.session_id LIKE ? ESCAPE '\\'", params: [`${escapeSqlLike(scope.id)}%`] };
}

type StatementSpec = {
  sql: string;
  /** MATCH candidate set the rank ordering can consume: archive-wide for native rank, scoped for explicit BM25. */
  candidateRows: "archive" | "scoped";
};

type StatementPair = {
  before: StatementSpec;
  after: StatementSpec;
  params: string[];
};

function statementsFor(scope: Scope): StatementPair {
  const predicate = scopePredicate(scope);
  const select = "SELECT m.id, m.turn_index, m.role, m.content, m.session_id";
  const nativeRank: StatementSpec = {
    sql: `${select}, rank
      FROM lcm_messages_fts f
      JOIN lcm_messages m ON m.id = f.rowid
      WHERE lcm_messages_fts MATCH ?${predicate.sql}
      ORDER BY rank
      LIMIT ?`,
    candidateRows: "archive",
  };
  const scopedBm25: StatementSpec = {
    sql: `${select}, bm25(lcm_messages_fts) AS rank
      FROM lcm_messages_fts f
      CROSS JOIN lcm_messages m ON m.id = f.rowid
      WHERE lcm_messages_fts MATCH ?${predicate.sql}
      ORDER BY rank, f.rowid
      LIMIT ?`,
    candidateRows: "scoped",
  };

  // Mirror the dispatch on both sides of #4280 rather than inventing a uniform
  // baseline: archive search stayed on native rank, exact-session search was
  // already scoped before the PR, and the PR moved prefix search onto scoped BM25.
  if (scope.kind === "archive") return { before: nativeRank, after: nativeRank, params: predicate.params };
  if (scope.kind === "exact") return { before: scopedBm25, after: scopedBm25, params: predicate.params };
  return { before: nativeRank, after: scopedBm25, params: predicate.params };
}

function countStatementsFor(scope: Scope): CountStatements {
  const predicate = scopePredicate(scope);
  return {
    archive: `
      SELECT COUNT(*) AS n
      FROM lcm_messages_fts f
      WHERE lcm_messages_fts MATCH ?
    `,
    scoped: `
      SELECT COUNT(*) AS n
      FROM lcm_messages_fts f
      JOIN lcm_messages m ON m.id = f.rowid
      WHERE lcm_messages_fts MATCH ?${predicate.sql}
    `,
    params: predicate.params,
  };
}

// The synthetic corpus uses only invented vocab/filler/unique tokens, none of
// which production treats as stopwords. An empty set is therefore identical to
// production's STOPWORDS for this fixed input while avoiding a second copy of it.
const EMPTY_STOPWORDS = new Set<string>();

function verifyRankPlan(
  db: Database.Database,
  spec: StatementSpec,
  params: readonly string[],
  label: string,
): void {
  // SAFETY: EXPLAIN is shape-only for a parameterized MATCH: the pinned better-sqlite3
  // build reports whether FTS5 consumed ORDER BY rank (INDEX 32) or SQLite is
  // using its own sorter (INDEX 0 plus a temporary B-tree). If either shape
  // drifts, the row-count accounting below would describe the wrong plan.
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${spec.sql}`).all("vocab00", ...params, TOP_K) as Array<{ detail: string }>;
  const details = plan.map((row) => row.detail);
  const nativeRankOrdered = details.some((detail) => detail.includes("VIRTUAL TABLE INDEX 32:"));
  const explicitScan = details.some((detail) => detail.includes("VIRTUAL TABLE INDEX 0:"));
  const temporarySort = details.some((detail) => detail === "USE TEMP B-TREE FOR ORDER BY");
  if (spec.candidateRows === "archive" && (!nativeRankOrdered || temporarySort)) {
    throw new Error(`${label} no longer uses the archive-wide native-rank plan: ${details.join(" | ")}`);
  }
  if (spec.candidateRows === "scoped" && (!explicitScan || !temporarySort)) {
    throw new Error(`${label} no longer uses the scoped explicit-BM25 sort plan: ${details.join(" | ")}`);
  }
}

function measurementFor(db: Database.Database, scope: Scope): Measurement {
  const search = statementsFor(scope);
  const counts = countStatementsFor(scope);
  verifyRankPlan(db, search.before, search.params, `${scope.id} before`);
  verifyRankPlan(db, search.after, search.params, `${scope.id} after`);
  const beforeStatement = db.prepare(search.before.sql);
  const afterStatement = db.prepare(search.after.sql);
  const archiveCountStatement = db.prepare(counts.archive);
  const scopedCountStatement = db.prepare(counts.scoped);
  const cache = new Map<string, number>();

  const count = (
    kind: "archive" | "scoped",
    ftsQuery: string,
  ): number => {
    const key = `${kind}\0${ftsQuery}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const statement = kind === "archive" ? archiveCountStatement : scopedCountStatement;
    const params = kind === "archive" ? [] : counts.params;
    // SAFETY: both COUNT statements project exactly one numeric aggregate column, n.
    const row = statement.get(ftsQuery, ...params) as { n: number };
    cache.set(key, row.n);
    return row.n;
  };

  return {
    beforeStatement,
    afterStatement,
    beforeCandidateRows: search.before.candidateRows,
    afterCandidateRows: search.after.candidateRows,
    searchParams: search.params,
    countArchive: (ftsQuery) => count("archive", ftsQuery),
    countScoped: (ftsQuery) => scope.kind === "archive"
      ? count("archive", ftsQuery)
      : count("scoped", ftsQuery),
  };
}

function compareImplementations(
  measurement: Measurement,
  query: string,
): ComparisonResult {
  const { match, contentWords } = analyzeQuery(query);
  const archiveMatchRows = measurement.countArchive(match);
  const scopedMatchRows = measurement.countScoped(match);

  const run = (implementation: "before" | "after") => {
    const statement = implementation === "before" ? measurement.beforeStatement : measurement.afterStatement;
    const candidateMode = implementation === "before" ? measurement.beforeCandidateRows : measurement.afterCandidateRows;
    let candidateRowsUpperBound = 0;
    const fetchHits = (ftsQuery: string, limit: number): Hit[] => {
      // COUNT is a worst-case upper bound for native-rank cursors because
      // ORDER BY rank + LIMIT can stop once enough rows survive the scalar
      // scope filter. It is exact input for the explicit-BM25 temporary sort.
      // The receipt field names carry UpperBound so neither case is presented
      // as a measured scan-row count.
      candidateRowsUpperBound += candidateMode === "archive"
        ? measurement.countArchive(ftsQuery)
        : measurement.countScoped(ftsQuery);
      // SAFETY: both statements project the Hit shape in insertion order.
      return statement.all(ftsQuery, ...measurement.searchParams, limit) as Hit[];
    };

    // topK is 10, so the production first-pass bound max(topK, seedHits) is topK.
    const firstPass = fetchHits(match, Math.max(TOP_K, FTS_BM25_TWO_PASS_SEED_HITS));
    const expansionTerms = extractRareNonQueryTermsFromHitBodies(
      firstPass.slice(0, FTS_BM25_TWO_PASS_SEED_HITS).map((hit) => hit.content),
      new Set(contentWords),
      EMPTY_STOPWORDS,
    );
    const expansionQuery = buildSecondPassFtsQuery(expansionTerms);
    const secondPass = expansionQuery ? fetchHits(expansionQuery, TOP_K) : [];
    const merged = mergeTwoPassRankedResults(firstPass, secondPass, TOP_K);
    return { ids: merged.map((hit) => hit.id), candidateRowsUpperBound };
  };

  const before = run("before");
  const after = run("after");
  const positions = Math.max(before.ids.length, after.ids.length);
  let headMoves = 0;
  for (let index = 0; index < positions; index++) {
    if (before.ids[index] !== after.ids[index]) headMoves++;
  }

  return {
    identical: headMoves === 0,
    headMoves,
    archiveMatchRows,
    scopedMatchRows,
    candidateRowsBeforeUpperBound: before.candidateRowsUpperBound,
    candidateRowsAfterUpperBound: after.candidateRowsUpperBound,
  };
}

const db = buildCorpus();
try {
  const rows = SCOPES.map((scope) => {
    const measurement = measurementFor(db, scope);
    const totals = {
      archiveMatchRows: 0,
      scopedMatchRows: 0,
      candidateRowsBeforeUpperBound: 0,
      candidateRowsAfterUpperBound: 0,
      identicalQueries: 0,
      headMoves: 0,
    };
    for (const query of queryTerms) {
      const result = compareImplementations(measurement, query);
      totals.archiveMatchRows += result.archiveMatchRows;
      totals.scopedMatchRows += result.scopedMatchRows;
      totals.candidateRowsBeforeUpperBound += result.candidateRowsBeforeUpperBound;
      totals.candidateRowsAfterUpperBound += result.candidateRowsAfterUpperBound;
      totals.identicalQueries += result.identical ? 1 : 0;
      totals.headMoves += result.headMoves;
    }
    return {
      sessionScope: scope.id,
      ...totals,
      queries: QUERIES_PER_SCOPE,
    };
  });

  const receipt = {
    schemaVersion: 2,
    teardown: "lcm-prefix-bm25",
    status: "measured",
    dependencies: REQUIRED_DEPENDENCIES,
    fixedInputs: {
      seed: SEED,
      corpusMessages: CORPUS_MESSAGES,
      sessions: SESSIONS,
      sessionScopes: [...SESSION_SCOPES],
      queriesPerScope: QUERIES_PER_SCOPE,
      topK: TOP_K,
      secondPassSeedHits: FTS_BM25_TWO_PASS_SEED_HITS,
    },
    rows,
  };
  const canonical = `${JSON.stringify(receipt, null, 2)}\n`;
  const problems = receiptProblems(receipt, canonical);
  if (problems.length > 0) {
    throw new Error(`bench generated an invalid receipt: ${problems.join("; ")}`);
  }
  process.stdout.write(canonical);
} finally {
  db.close();
}
