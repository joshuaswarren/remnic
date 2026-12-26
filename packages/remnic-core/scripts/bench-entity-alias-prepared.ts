/**
 * Prepared-alias benchmark — the entity-candidate resolver loops in
 * `entity-retrieval.ts` (`resolveExplicitCandidates` /
 * `resolveLanguageIndependentExplicitCandidates` / `resolveRecentTurnCandidates`).
 *
 * Every resolver re-ran `normalizeEntityText` + `tokenize` on every alias
 * for every query and every recent turn — O(entities x aliases x turns)
 * of identical string work per recall, though the entity index is
 * immutable for a recall. The change prepares each alias once per index
 * (WeakMap-keyed table) and scores pairs against it.
 *
 *   - `old`: verbatim copy of `resolveRecentTurnCandidates`'s inner loops
 *     (the heaviest of the three — one full entities x aliases sweep per
 *     transcript turn).
 *
 *   - `new`: the same loops against the prepared-alias table.
 *
 * Arms alternate per rep so drift lands on both sides evenly. Parity is
 * asserted: the candidate maps must be deep-equal.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-entity-alias-prepared.ts
 *        [--entities=N] [--aliases=N] [--turns=N] [--reps=N]
 */
import { performance } from "node:perf_hooks";
import process from "node:process";

import {
  prepareAlias,
  prepareAliasQuery,
  scorePreparedAliasMatch,
} from "../src/entity-alias-score.js";
import type {
  EntityMentionIndex,
  EntityMentionIndexEntry,
} from "../src/entity-mention-index-state.js";
import { legacyScoreAliasMatch } from "../src/testing/legacy-entity-alias-score.js";
import type { TranscriptEntry } from "../src/types.js";

interface Options {
  entities: number;
  aliases: number;
  turns: number;
  reps: number;
}

function parseArgs(): Options {
  const opts: Options = { entities: 300, aliases: 4, turns: 8, reps: 9 };
  for (const arg of process.argv.slice(2)) {
    const m = /^--(\w+)=(.+)$/.exec(arg);
    if (!m) continue;
    const key = m[1];
    if (key === "entities" || key === "aliases" || key === "turns" || key === "reps") {
      opts[key] = Number(m[2]);
    }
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
  return [...new Set(values)];
}

/** Verbatim pre-change resolveRecentTurnCandidates body. */
function oldResolveRecentTurnCandidates(
  index: EntityMentionIndex,
  transcriptEntries: TranscriptEntry[],
  recentTurns: number,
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

/** New body — same loops over the prepared-alias table. */
function newResolveRecentTurnCandidates(
  index: EntityMentionIndex,
  transcriptEntries: TranscriptEntry[],
  recentTurns: number,
): EntityCandidate[] {
  const recentEntries = transcriptEntries.slice(-recentTurns);
  const candidates = new Map<string, EntityCandidate>();
  const entries = index.entities.map((entry) => ({
    entry,
    aliases: uniqueStrings([entry.name, ...entry.aliases]).map(prepareAlias),
  }));
  for (let indexOffset = recentEntries.length - 1; indexOffset >= 0; indexOffset -= 1) {
    const turn = recentEntries[indexOffset];
    const recencyBoost = recentEntries.length - indexOffset;
    const roleWeight = turn.role === "user" ? 2 : turn.role === "assistant" ? -1 : 0;
    const turnQuery = prepareAliasQuery(turn.content);
    for (const { entry, aliases } of entries) {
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
  const rand = (): number => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const FIRST = ["Alice", "Bob", "Carol", "Dana", "Erin", "Frank", "Grace", "Henry", "Iris", "Jack"];
  const LAST = ["Example", "Sample", "Tester", "Builder", "Walker", "Singer", "Planner", "Coder"];
  const out: EntityMentionIndexEntry[] = [];
  for (let i = 0; i < entities; i += 1) {
    const name = `${FIRST[i % FIRST.length]} ${LAST[(i / FIRST.length | 0) % LAST.length]}-${i}`;
    const aliasList: string[] = [];
    for (let a = 0; a < aliases; a += 1) {
      aliasList.push(
        `${FIRST[(i + a) % FIRST.length].toLowerCase()}${a === 0 ? "" : ` alt${a}`}${rand() < 0.2 ? " Person" : ""}`,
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

// Warm both arms' one-time costs: the new path prepares the table once per
// index inside the resolver via a WeakMap; the bench replicates that by
// including prepare in the timed arm (identical per-call cost).
let oldMs = 0;
let newMs = 0;
for (let rep = 0; rep < opts.reps; rep += 1) {
  const timeIt = (fn: () => EntityCandidate[]) => {
    const start = performance.now();
    const out = fn();
    return { ms: performance.now() - start, out };
  };
  const first = rep % 2 === 0
    ? timeIt(() => oldResolveRecentTurnCandidates(index, turns, opts.turns))
    : timeIt(() => newResolveRecentTurnCandidates(index, turns, opts.turns));
  const second = rep % 2 === 0
    ? timeIt(() => newResolveRecentTurnCandidates(index, turns, opts.turns))
    : timeIt(() => oldResolveRecentTurnCandidates(index, turns, opts.turns));
  const oldRun = rep % 2 === 0 ? first : second;
  const newRun = rep % 2 === 0 ? second : first;
  oldMs += oldRun.ms;
  newMs += newRun.ms;
  const sig = (rows: EntityCandidate[]) => rows.map((r) => `${r.entry.canonicalId}|${r.alias}|${r.score}`).join(",");
  if (sig(oldRun.out) !== sig(newRun.out)) {
    console.error(`PARITY FAIL at rep ${rep}`);
    process.exit(1);
  }
}

const oldAvg = oldMs / opts.reps;
const newAvg = newMs / opts.reps;
console.log(`entities=${opts.entities} aliases=${opts.aliases} turns=${opts.turns} reps=${opts.reps}`);
console.log(`old per-pair normalize : ${oldAvg.toFixed(2)} ms`);
console.log(`new prepared table     : ${newAvg.toFixed(2)} ms`);
console.log(`speedup                : ${(oldAvg / newAvg).toFixed(2)}x`);
