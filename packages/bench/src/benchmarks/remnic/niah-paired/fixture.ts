/**
 * Paired Forward-vs-Reversed NIAH fixture (Workbook #239; Meta BCA
 * arXiv:2612.22625v1).
 *
 * Every case renders the SAME standing-memory-style document twice; the
 * only difference is the target needle's clause order:
 *
 *   forward   "- The verification code for <KEY> is <VALUE>."
 *   reversed  "- <VALUE> is the verification code for <KEY>." (value first)
 *
 * The question is identical in both orientations, so the only signal a
 * model can react to is whether the entity key precedes or follows its
 * value in context — the paired design isolates the value-before-key
 * retrieval deficit the hygiene lint in
 * `@remnic/core` `key-before-value-layout.ts` guards against.
 *
 * Distractor lines are byte-identical across the pair and mix both clause
 * shapes, so the needle's ordering is never the only reversed line.
 * Deterministic: every case derives from (seed, case id).
 */

import { STANDING_BLOCK_HEADER, STANDING_BLOCK_INSTRUCTION } from "@remnic/core";

export type NiahOrdering = "forward" | "reversed";
export const NIAH_ORDERINGS: readonly NiahOrdering[] = ["forward", "reversed"];

export interface NiahDistractor {
  key: string;
  value: string;
  ordering: NiahOrdering;
}

export interface NiahCase {
  id: string;
  key: string;
  value: string;
  index: number;
  depth: number;
  fillerCount: number;
  distractors: NiahDistractor[];
  question: string;
}

export interface NiahGridRow {
  caseId: string;
  ordering: NiahOrdering;
  depth: number;
  fillerCount: number;
  key: string;
  value: string;
  question: string;
  document: string;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedFor(seed: number, id: string): number {
  let h = seed >>> 0;
  for (let i = 0; i < id.length; i += 1) {
    h = (Math.imul(h, 31) + id.charCodeAt(i)) | 0;
  }
  return h >>> 0;
}

function code(rng: () => number): string {
  return String(Math.floor(rng() * 1_000_000)).padStart(6, "0");
}

export function needleLine(key: string, value: string, ordering: NiahOrdering): string {
  if (ordering === "forward") {
    return `- The verification code for ${key} is ${value}.`;
  }
  if (ordering === "reversed") {
    return `- ${value} is the verification code for ${key}.`;
  }
  throw new Error(`unknown ordering: ${ordering}`);
}

function fillerLine(key: string, value: string, ordering: NiahOrdering): string {
  if (ordering === "forward") {
    return `- The archive reference for ${key} is ${value}.`;
  }
  return `- ${value} is the archive reference for ${key}.`;
}

export function buildNiahCase(id: string, opts: { fillers: number; depth: number; seed: number }): NiahCase {
  if (!(opts.fillers >= 0) || !Number.isInteger(opts.fillers)) {
    throw new Error(`fillers must be a non-negative integer, got ${opts.fillers}`);
  }
  if (!(opts.depth >= 0 && opts.depth <= 1)) {
    throw new Error(`depth must be in [0, 1], got ${opts.depth}`);
  }
  const rng = mulberry32(seedFor(opts.seed, id));
  const key = `agent-${id.toUpperCase()}`;
  const value = code(rng);
  const distractors: NiahDistractor[] = [];
  for (let i = 0; i < opts.fillers; i += 1) {
    distractors.push({
      key: `worker-${String.fromCharCode(65 + (i % 26))}${String(i).padStart(2, "0")}`,
      value: code(rng),
      ordering: NIAH_ORDERINGS[i % 2],
    });
  }
  const index = Math.min(opts.fillers, Math.round(opts.depth * opts.fillers));
  return {
    id,
    key,
    value,
    index,
    depth: opts.depth,
    fillerCount: opts.fillers,
    distractors,
    question: `What is the verification code for ${key}? Answer with the code only.`,
  };
}

export function renderNiahDocument(niahCase: NiahCase, ordering: NiahOrdering): string {
  const lines = niahCase.distractors.map((d) => fillerLine(d.key, d.value, d.ordering));
  lines.splice(niahCase.index, 0, needleLine(niahCase.key, niahCase.value, ordering));
  return [STANDING_BLOCK_HEADER, "", ...lines, "", STANDING_BLOCK_INSTRUCTION].join("\n");
}

export function buildNiahGrid(opts: {
  cases: number;
  fillers: number;
  depths: readonly number[];
  seed: number;
}): NiahGridRow[] {
  if (!(opts.cases >= 1) || !Number.isInteger(opts.cases)) {
    throw new Error(`cases must be a positive integer, got ${opts.cases}`);
  }
  if (opts.depths.length === 0) {
    throw new Error("depths must be a non-empty list");
  }
  const rows: NiahGridRow[] = [];
  for (let i = 0; i < opts.cases; i += 1) {
    const niahCase = buildNiahCase(`n${String(i).padStart(4, "0")}`, {
      fillers: opts.fillers,
      depth: opts.depths[i % opts.depths.length],
      seed: opts.seed,
    });
    for (const ordering of NIAH_ORDERINGS) {
      rows.push({
        caseId: niahCase.id,
        ordering,
        depth: niahCase.depth,
        fillerCount: niahCase.fillerCount,
        key: niahCase.key,
        value: niahCase.value,
        question: niahCase.question,
        document: renderNiahDocument(niahCase, ordering),
      });
    }
  }
  return rows;
}

/** Exact-token match: the value must appear as a whole token. */
export function scoreNiahResponse(text: string, value: string): boolean {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`).test(text);
}

export interface NiahPairSummary {
  pairs: number;
  accuracy: Record<NiahOrdering, number>;
  reversalGap: number;
  bothCorrect: number;
  forwardOnly: number;
  reversedOnly: number;
  neither: number;
  discordant: number;
}

export function summarizeNiahPairs(
  rows: ReadonlyArray<{ caseId: string; ordering: NiahOrdering; correct: boolean }>
): NiahPairSummary {
  const perCase = new Map<string, { forward: boolean; reversed: boolean }>();
  const totals: Record<NiahOrdering, { n: number; ok: number }> = {
    forward: { n: 0, ok: 0 },
    reversed: { n: 0, ok: 0 },
  };
  for (const row of rows) {
    const c = perCase.get(row.caseId) ?? { forward: false, reversed: false };
    c[row.ordering] = c[row.ordering] || row.correct;
    perCase.set(row.caseId, c);
    totals[row.ordering].n += 1;
    if (row.correct) totals[row.ordering].ok += 1;
  }
  let bothCorrect = 0;
  let forwardOnly = 0;
  let reversedOnly = 0;
  let neither = 0;
  for (const c of perCase.values()) {
    if (c.forward && c.reversed) bothCorrect += 1;
    else if (c.forward) forwardOnly += 1;
    else if (c.reversed) reversedOnly += 1;
    else neither += 1;
  }
  const accuracy: Record<NiahOrdering, number> = {
    forward: totals.forward.n === 0 ? 0 : totals.forward.ok / totals.forward.n,
    reversed: totals.reversed.n === 0 ? 0 : totals.reversed.ok / totals.reversed.n,
  };
  return {
    pairs: perCase.size,
    accuracy,
    reversalGap: Math.round((accuracy.forward - accuracy.reversed) * 10000) / 10000,
    bothCorrect,
    forwardOnly,
    reversedOnly,
    neither,
    discordant: forwardOnly + reversedOnly,
  };
}
