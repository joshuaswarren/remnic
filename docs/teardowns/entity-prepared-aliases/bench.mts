/**
 * Counts the alias work in recent-turn entity resolution on either side of
 * #4207 and prints a measured receipt (schema v1, validate-receipt.mjs).
 *
 * The baseline scores every alias against every turn with the pre-#4207 scorer
 * the repo keeps as a test oracle, which normalizes the alias on each call. The
 * other arm uses the production table, token index and scorer. Both share the
 * candidate loop below, which mirrors resolveRecentTurnCandidates in
 * entity-retrieval.ts (not exported). Nothing here is timed.
 *
 * Usage: node --import tsx docs/teardowns/entity-prepared-aliases/bench.mts
 */
import { execFileSync } from "node:child_process";
import { cpus } from "node:os";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  type AliasQuery,
  prepareAliasQuery,
  scorePreparedAliasMatch,
} from "../../../packages/remnic-core/src/entity-alias-score.js";
import type {
  EntityMentionIndex,
  EntityMentionIndexEntry,
} from "../../../packages/remnic-core/src/entity-mention-index-state.js";
import {
  buildPreparedEntityAliases,
  candidateEntriesForQuery,
  type PreparedEntityAliases,
} from "../../../packages/remnic-core/src/entity-prepared-aliases.js";
import { legacyScoreAliasMatch } from "../../../packages/remnic-core/src/testing/legacy-entity-alias-score.js";
import {
  expectedRows,
  receiptProblems,
  REQUIRED_DEPENDENCIES,
  REQUIRED_FIXED_INPUTS,
  TEARDOWN_SLUG,
  verdictFor,
} from "./validate-receipt.mjs";

// The names, alias shapes and turns follow #4207's own bench
// (packages/remnic-core/scripts/bench-entity-alias-prepared.ts).
const FIRST = ["Alice", "Bob", "Carol", "Dana", "Erin", "Frank", "Grace", "Henry", "Iris", "Jack"];
const LAST = ["Example", "Sample", "Tester", "Builder", "Walker", "Singer", "Planner", "Coder"];
const TURN_LINES = [
  "who is alice and what did she say about the roadmap",
  "tell me about bob alt1 please",
  "did carol review the carol-2 design doc",
  "nothing entity related at all, just some text about weather",
  "what about that person person person thing",
];

interface Turn {
  role: "user" | "assistant";
  content: string;
}

interface Scored {
  canonicalId: string;
  alias: string;
  score: number;
}

function buildIndex(entities: number): EntityMentionIndex {
  const entries: EntityMentionIndexEntry[] = Array.from({ length: entities }, (_, i) => ({
    canonicalId: `entity-${i}`,
    name: `${FIRST[i % FIRST.length]} ${LAST[Math.floor(i / FIRST.length) % LAST.length]}-${i}`,
    type: "person",
    aliases: Array.from({ length: REQUIRED_FIXED_INPUTS.extraAliasesPerEntity }, (_unused, a) => {
      const first = FIRST[(i + a) % FIRST.length].toLowerCase();
      return `${first}${a === 0 ? "" : ` alt${a}`}${(i + a) % 5 === 0 ? " Person" : ""}`;
    }),
    facts: [],
    timelineFacts: [],
    structuredSections: [],
    timeline: [],
    relationships: [],
    activity: [],
    factCount: 0,
    memorySnippets: [],
    nativeChunks: [],
  }));
  return { version: 4, updatedAt: "2026-01-01T00:00:00Z", entities: entries };
}

/** "accented" adds one word that matches no alias, so only the non-ASCII fallback differs. */
function buildTurns(turnText: string): Turn[] {
  const suffix = turnText === "accented" ? " café" : "";
  return Array.from({ length: REQUIRED_FIXED_INPUTS.turns }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: `${TURN_LINES[i % TURN_LINES.length]}${suffix}`,
  }));
}

/** resolveRecentTurnCandidates with the pair scan passed in. */
function resolveCandidates(turns: Turn[], scan: (query: AliasQuery) => Iterable<Scored>): Scored[] {
  const candidates = new Map<string, Scored>();
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    const weight = Math.max(0, 6 - (turns.length - i)) + (turn.role === "user" ? 2 : -1);
    for (const { canonicalId, alias, score } of scan(prepareAliasQuery(turn.content))) {
      if (score <= 0) continue;
      const current = candidates.get(canonicalId);
      if (!current || score + weight > current.score) {
        candidates.set(canonicalId, { canonicalId, alias, score: score + weight });
      }
    }
  }
  return [...candidates.values()].sort((left, right) => right.score - left.score);
}

/** Index entries candidateEntriesForQuery reads before it returns; none on the full-table fallback. */
function postingVisits(table: PreparedEntityAliases, query: AliasQuery): number {
  if (!query.isAscii) return 0;
  let visits = table.alwaysCheckIndices.length;
  for (const token of query.tokens) visits += table.entryIndicesByToken.get(token)?.length ?? 0;
  return visits;
}

function measure(entities: number, turnText: string) {
  const index = buildIndex(entities);
  const turns = buildTurns(turnText);
  const table = buildPreparedEntityAliases(index);
  let baselinePairs = 0;
  let indexedPairs = 0;
  let visits = 0;

  const baseline = resolveCandidates(turns, function* (query) {
    for (const entry of index.entities) {
      for (const alias of new Set([entry.name, ...entry.aliases])) {
        baselinePairs += 1;
        yield { canonicalId: entry.canonicalId, alias, score: legacyScoreAliasMatch(query, alias) };
      }
    }
  });
  const indexed = resolveCandidates(turns, function* (query) {
    visits += postingVisits(table, query);
    for (const { entry, aliases } of candidateEntriesForQuery(table, query)) {
      for (const prepared of aliases) {
        indexedPairs += 1;
        yield {
          canonicalId: entry.canonicalId,
          alias: prepared.alias,
          score: scorePreparedAliasMatch(query, prepared),
        };
      }
    }
  });

  if (baseline.length === 0) throw new Error("the fixture resolves no candidates, so parity would be vacuous");
  return {
    entities,
    turnText,
    aliases: table.entries.reduce((total, { aliases }) => total + aliases.length, 0),
    baselinePairs,
    indexedPairs,
    postingVisits: visits,
    identicalCandidates: JSON.stringify(baseline) === JSON.stringify(indexed),
  };
}

/** HEAD, refused when the measured sources differ from it: the receipt would name the wrong code. */
function measuredCommit(): string {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: here, encoding: "utf8" }).trim();
  const dirty = git(
    "status", "--porcelain", "--", ":/packages/remnic-core/src", "bench.mts", "validate-receipt.mjs",
  );
  if (dirty) throw new Error(`commit these files before measuring:\n${dirty}`);
  return git("rev-parse", "HEAD");
}

const rows = expectedRows().map(({ entities, turnText }) => measure(entities, turnText));
const receipt = {
  schemaVersion: 1,
  teardown: TEARDOWN_SLUG,
  status: "measured",
  commit: measuredCommit(),
  hardware: { platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model.trim() || "unknown" },
  verdict: verdictFor(rows),
  dependencies: REQUIRED_DEPENDENCIES,
  fixedInputs: REQUIRED_FIXED_INPUTS,
  rows,
};
const text = `${JSON.stringify(receipt, null, 2)}\n`;
const problems = receiptProblems(text);
if (problems.length > 0) throw new Error(`bench produced an invalid receipt: ${problems.join("; ")}`);
process.stdout.write(text);
