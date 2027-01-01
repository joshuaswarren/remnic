/**
 * Prepared-alias benchmark — the entity-candidate resolver loops in
 * `entity-retrieval.ts` (`resolveExplicitCandidates` /
 * `resolveLanguageIndependentExplicitCandidates` / `resolveRecentTurnCandidates`).
 *
 * Every resolver re-ran `normalizeEntityText` + `tokenize` on every alias
 * for every query and every recent turn — O(entities x aliases x turns)
 * of identical string work per recall, though the entity index is
 * immutable for a recall. The production path prepares each alias once per
 * index (WeakMap-keyed table with a token inverted index) and scores only
 * candidate entries via `candidateEntriesForQuery` + `scorePreparedAliasMatch`.
 *
 *   - `old`: verbatim copy of `resolveRecentTurnCandidates`'s inner loops
 *     using the independent pre-change `legacyScoreAliasMatch` oracle.
 *   - `new (cold)`: builds a fresh `PreparedEntityAliases` table inside the
 *     timed arm and resolves via `candidateEntriesForQuery` + `scorePreparedAliasMatch`.
 *   - `new (warm)`: resolves against the WeakMap-cached `preparedAliasesFor(index)`
 *     (the steady-state path across resolvers and repeat recalls).
 *
 * Arms alternate per rep so drift lands on both sides evenly. Parity is
 * asserted on every rep: candidate ids, winning aliases, scores, and order
 * must be identical.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-entity-alias-prepared.ts
 *        [--entities=N] [--aliases=N] [--turns=N] [--reps=N]
 */
import { performance } from "node:perf_hooks";
import process from "node:process";

import { prepareAliasQuery, scorePreparedAliasMatch } from "../src/entity-alias-score.js";
import type { EntityMentionIndex, EntityMentionIndexEntry } from "../src/entity-mention-index-state.js";
import {
  buildPreparedEntityAliases,
  candidateEntriesForQuery,
  preparedAliasesFor,
} from "../src/entity-prepared-aliases.js";
import { legacyScoreAliasMatch } from "../src/testing/legacy-entity-alias-score.js";
import type { TranscriptEntry } from "../src/types.js";

interface Options {
  entities: number;
  aliases: number;
  turns: number;
  reps: number;
}

const USAGE =
  "Usage: tsx packages/remnic-core/scripts/bench-entity-alias-prepared.ts [--entities=<pos-int>] [--aliases=<pos-int>] [--turns=<pos-int>] [--reps=<pos-int>]";

function parsePositiveSafeInteger(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    console.error(`Invalid value for --${flag}: ${raw}\n${USAGE}`);
    process.exit(2);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    console.error(`Invalid value for --${flag}: ${raw}\n${USAGE}`);
    process.exit(2);
  }
  return value;
}

function parseArgs(): Options {
  const opts: Options = { entities: 300, aliases: 4, turns: 8, reps: 9 };
  for (const arg of process.argv.slice(2)) {
    const m = /^--(entities|aliases|turns|reps)=(.+)$/.exec(arg);
    if (!m) {
      console.error(`Unsupported argument: ${arg}\n${USAGE}`);
      process.exit(2);
    }
    const key = m[1];
    const value = parsePositiveSafeInteger(m[2], key);
    if (key === "entities") opts.entities = value;
    else if (key === "aliases") opts.aliases = value;
    else if (key === "turns") opts.turns = value;
    else opts.reps = value;
  }
  return opts;
}

interface EntityCandidate {
  entry: EntityMentionIndexEntry;
  alias: string;
  score: number;
  source: "recent_turn";
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}

/** Verbatim pre-change resolveRecentTurnCandidates body. */
function oldResolveRecentTurnCandidates(
  index: EntityMentionIndex,
  transcriptEntries: TranscriptEntry[],
  recentTurns: number
): EntityCandidate[] {
  const recentEntries = transcriptEntries.slice(-recentTurns);
  const candidates = new Map<string, EntityCandidate>();
  for (let indexOffset = recentEntries.length - 1; indexOffset >= 0; indexOffset -= 1) {
    const turn = recentEntries[indexOffset];
    const recencyBoost = recentEntries.length - indexOffset;
    const roleWeight = turn.role === "user" ? 2 : turn.role === "assistant" ? -1 : 0;
    const turnQuery = prepareAliasQuery(turn.content);
    for (const entry of index.entities) {
      const aliases = uniqueStrings([entry.name, ...entry.aliases]);
      for (const alias of aliases) {
        const score = legacyScoreAliasMatch(turnQuery, alias);
        if (score <= 0) continue;
        const current = candidates.get(entry.canonicalId);
        const weightedScore = score + Math.max(0, 6 - recencyBoost) + roleWeight;
        if (!current || weightedScore > current.score) {
          candidates.set(entry.canonicalId, {
            entry,
            alias,
            score: weightedScore,
            source: "recent_turn",
          });
        }
      }
    }
  }
  return [...candidates.values()].sort((left, right) => right.score - left.score);
}

/** Production resolveRecentTurnCandidates using prepared table + inverted token index. */
function newResolveRecentTurnCandidates(
  index: EntityMentionIndex,
  transcriptEntries: TranscriptEntry[],
  recentTurns: number,
  useWeakMapCache: boolean
): EntityCandidate[] {
  const recentEntries = transcriptEntries.slice(-recentTurns);
  const candidates = new Map<string, EntityCandidate>();
  const preparedTable = useWeakMapCache ? preparedAliasesFor(index) : buildPreparedEntityAliases(index);
  for (let indexOffset = recentEntries.length - 1; indexOffset >= 0; indexOffset -= 1) {
    const turn = recentEntries[indexOffset];
    const recencyBoost = recentEntries.length - indexOffset;
    const roleWeight = turn.role === "user" ? 2 : turn.role === "assistant" ? -1 : 0;
    const turnQuery = prepareAliasQuery(turn.content);
    for (const { entry, aliases } of candidateEntriesForQuery(preparedTable, turnQuery)) {
      for (const prepared of aliases) {
        const score = scorePreparedAliasMatch(turnQuery, prepared);
        if (score <= 0) continue;
        const current = candidates.get(entry.canonicalId);
        const weightedScore = score + Math.max(0, 6 - recencyBoost) + roleWeight;
        if (!current || weightedScore > current.score) {
          candidates.set(entry.canonicalId, {
            entry,
            alias: prepared.alias,
            score: weightedScore,
            source: "recent_turn",
          });
        }
      }
    }
  }
  return [...candidates.values()].sort((left, right) => right.score - left.score);
}

function buildIndex(entities: number, aliases: number): EntityMentionIndex {
  let state = 0x9e3779b9;
  const rand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const FIRST = ["Alice", "Bob", "Carol", "Dana", "Erin", "Frank", "Grace", "Henry", "Iris", "Jack"];
  const LAST = ["Example", "Sample", "Tester", "Builder", "Walker", "Singer", "Planner", "Coder"];
  const out: EntityMentionIndexEntry[] = [];
  for (let i = 0; i < entities; i += 1) {
    const name = `${FIRST[i % FIRST.length]} ${LAST[((i / FIRST.length) | 0) % LAST.length]}-${i}`;
    const aliasList: string[] = [];
    for (let a = 0; a < aliases; a += 1) {
      aliasList.push(
        `${FIRST[(i + a) % FIRST.length].toLowerCase()}${a === 0 ? "" : ` alt${a}`}${rand() < 0.2 ? " Person" : ""}`
      );
    }
    out.push({
      canonicalId: `entity-${i}`,
      name,
      type: "person",
      aliases: aliasList,
      facts: [],
      timelineFacts: [],
      structuredSections: [],
      timeline: [],
      relationships: [],
      activity: [],
      factCount: 0,
      memorySnippets: [],
      nativeChunks: [],
    });
  }
  return { version: 4, updatedAt: "2026-01-01T00:00:00Z", entities: out };
}

function buildTurns(turns: number): TranscriptEntry[] {
  const lines = [
    "who is alice and what did she say about the roadmap",
    "tell me about bob alt1 please",
    "did carol review the carol-2 design doc",
    "nothing entity related at all, just some text about weather",
    "what about that person person person thing",
  ];
  const out: TranscriptEntry[] = [];
  for (let i = 0; i < turns; i += 1) {
    out.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: lines[i % lines.length],
      timestamp: `2026-01-0${(i % 9) + 1}T00:00:00Z`,
      sessionKey: "bench",
      turnId: `turn-${i}`,
    });
  }
  return out;
}

const opts = parseArgs();
const index = buildIndex(opts.entities, opts.aliases);
const turns = buildTurns(opts.turns);

const sig = (rows: EntityCandidate[]) => rows.map((r) => `${r.entry.canonicalId}|${r.alias}|${r.score}`).join(",");

function runAbba(label: string, useWeakMapCache: boolean): void {
  if (useWeakMapCache) {
    preparedAliasesFor(index);
  }
  let oldMs = 0;
  let newMs = 0;
  for (let rep = 0; rep < opts.reps; rep += 1) {
    const timeIt = (fn: () => EntityCandidate[]) => {
      const start = performance.now();
      const out = fn();
      return { ms: performance.now() - start, out };
    };
    const first =
      rep % 2 === 0
        ? timeIt(() => oldResolveRecentTurnCandidates(index, turns, opts.turns))
        : timeIt(() => newResolveRecentTurnCandidates(index, turns, opts.turns, useWeakMapCache));
    const second =
      rep % 2 === 0
        ? timeIt(() => newResolveRecentTurnCandidates(index, turns, opts.turns, useWeakMapCache))
        : timeIt(() => oldResolveRecentTurnCandidates(index, turns, opts.turns));
    const oldRun = rep % 2 === 0 ? first : second;
    const newRun = rep % 2 === 0 ? second : first;
    oldMs += oldRun.ms;
    newMs += newRun.ms;
    if (sig(oldRun.out) !== sig(newRun.out)) {
      console.error(`PARITY FAIL (${label}) at rep ${rep}`);
      process.exit(1);
    }
  }
  const oldAvg = oldMs / opts.reps;
  const newAvg = newMs / opts.reps;
  console.log(
    `[${label}] old=${oldAvg.toFixed(2)} ms  new=${newAvg.toFixed(2)} ms  speedup=${(oldAvg / newAvg).toFixed(2)}x`
  );
}

console.log(`entities=${opts.entities} aliases=${opts.aliases} turns=${opts.turns} reps=${opts.reps}`);
runAbba("cold prepare+scan", false);
runAbba("warm WeakMap scan", true);
