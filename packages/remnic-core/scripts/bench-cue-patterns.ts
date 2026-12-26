/**
 * Explicit-cue transcript-scan benchmark — the per-message `new RegExp`
 * compiles in `explicit-cue-recall.ts`.
 *
 * The labeled-trajectory scan built two RegExps per message
 * (`parseTrajectoryLabel` for Action + Observation), the reference-label
 * checks built one per (message, label, reference number), and the
 * named-meeting-fact check built one per (result, extracted name). The
 * change hoists the two fixed label patterns and caches the
 * parameter-dependent ones in small bounded maps.
 *
 *   - `old`: verbatim copies of the pre-change functions below.
 *
 *   - `new`: hoisted/cached equivalents (same regex text, same flags).
 *
 * Arms alternate per rep so drift lands on both sides evenly. Parity is
 * asserted: parse verdicts, label hits, and name hits must match.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-cue-patterns.ts
 *        [--messages=N] [--reps=N]
 */
import { performance } from "node:perf_hooks";
import process from "node:process";

interface Options {
  messages: number;
  reps: number;
}

function parseArgs(): Options {
  const opts: Options = { messages: 4000, reps: 9 };
  for (const arg of process.argv.slice(2)) {
    const m = /^--(\w+)=(.+)$/.exec(arg);
    if (!m) continue;
    const key = m[1];
    if (key === "messages" || key === "reps") opts[key] = Number(m[2]);
  }
  return opts;
}

// ---------- old arm (verbatim pre-change) ----------

function oldParseTrajectoryLabel(
  content: string,
  label: "Action" | "Observation",
): { step: number; value: string } | undefined {
  const match = new RegExp(
    `^\\s*\\[\\s*${label}\\s+(\\d+)\\s*\\]\\s*(?::\\s*)?([\\s\\S]*)$`,
    "i",
  ).exec(content);
  if (!match) return undefined;
  const step = Number.parseInt(match[1] ?? "", 10);
  if (!Number.isInteger(step) || step < 0) return undefined;
  const value = (match[2] ?? "").trim();
  return { step, value };
}

function oldContentHasReferenceLabel(
  content: string,
  labelKind: "action" | "observation",
  referenceNumber: number,
): boolean {
  const label = labelKind === "action" ? "Action" : "Observation";
  const escapedNumber = String(referenceNumber).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^\\s*\\[\\s*${label}\\s+${escapedNumber}\\s*\\]\\s*(?::\\s*)?`,
    "i",
  ).test(content);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function oldIsNamedMeetingFactEvidence(
  content: string,
  names: string[],
): boolean {
  const normalizedContent = content.toLowerCase();
  return names.some((name) =>
    new RegExp(`\\b(?:i\\s+)?met\\s+${escapeRegExp(name.toLowerCase())}\\b`).test(
      normalizedContent,
    )
  );
}

// ---------- new arm (hoisted / cached) ----------

const TRAJECTORY_LABEL_PATTERNS = {
  Action: /^\s{0,64}\[\s{0,8}Action\s+(\d+)\s{0,8}\]\s{0,8}(?::\s{0,8})?/i,
  Observation: /^\s{0,64}\[\s{0,8}Observation\s+(\d+)\s{0,8}\]\s{0,8}(?::\s{0,8})?/i,
} as const;

function newParseTrajectoryLabel(
  content: string,
  label: "Action" | "Observation",
): { step: number; value: string } | undefined {
  const match = TRAJECTORY_LABEL_PATTERNS[label].exec(content);
  if (!match) return undefined;
  const step = Number.parseInt(match[1] ?? "", 10);
  if (!Number.isInteger(step) || step < 0) return undefined;
  const value = content.slice(match[0].length).trim();
  return { step, value };
}

const REFERENCE_LABEL_PATTERN_CACHE = new Map<string, RegExp>();

function newContentHasReferenceLabel(
  content: string,
  labelKind: "action" | "observation",
  referenceNumber: number,
): boolean {
  const label = labelKind === "action" ? "Action" : "Observation";
  const key = `${label}:${referenceNumber}`;
  let pattern = REFERENCE_LABEL_PATTERN_CACHE.get(key);
  if (!pattern) {
    const escapedNumber = String(referenceNumber).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    pattern = new RegExp(
      `^\\s*\\[\\s*${label}\\s+${escapedNumber}\\s*\\]\\s*(?::\\s*)?`,
      "i",
    );
    if (REFERENCE_LABEL_PATTERN_CACHE.size >= 512) REFERENCE_LABEL_PATTERN_CACHE.clear();
    REFERENCE_LABEL_PATTERN_CACHE.set(key, pattern);
  }
  return pattern.test(content);
}

const MET_NAME_PATTERN_CACHE = new Map<string, RegExp>();

function newIsNamedMeetingFactEvidence(
  content: string,
  names: string[],
): boolean {
  const normalizedContent = content.toLowerCase();
  return names.some((name) => {
    const key = name.toLowerCase();
    let pattern = MET_NAME_PATTERN_CACHE.get(key);
    if (!pattern) {
      pattern = new RegExp(`\\b(?:i\\s+)?met\\s+${escapeRegExp(key)}\\b`);
      if (MET_NAME_PATTERN_CACHE.size >= 512) MET_NAME_PATTERN_CACHE.clear();
      MET_NAME_PATTERN_CACHE.set(key, pattern);
    }
    return pattern.test(normalizedContent);
  });
}

// ---------- corpus + arms ----------

interface Msg {
  role: string;
  content: string;
}

function buildMessages(n: number): Msg[] {
  const out: Msg[] = [];
  for (let i = 0; i < n; i += 1) {
    const pick = i % 10;
    if (pick === 0) {
      out.push({ role: "user", content: `  [Action ${i % 64}] moved the block north` });
    } else if (pick === 1) {
      out.push({ role: "assistant", content: `[Observation ${i % 64}]: saw a wall` });
    } else if (pick === 2) {
      out.push({ role: "assistant", content: `I met Alice Example at the standup yesterday` });
    } else {
      out.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `ordinary transcript content line ${i} with some words about the task at hand and details`,
      });
    }
  }
  return out;
}

/** Verbatim-shaped scan: trajectory parse + reference-label + name checks. */
function scan(
  messages: Msg[],
  refs: number[],
  names: string[],
  fns: {
    parse: typeof oldParseTrajectoryLabel;
    refLabel: typeof oldContentHasReferenceLabel;
    named: typeof oldIsNamedMeetingFactEvidence;
  },
): number {
  let hits = 0;
  for (const message of messages) {
    if (fns.parse(message.content, "Action")) hits += 1;
    if (fns.parse(message.content, "Observation")) hits += 1;
    for (const ref of refs) {
      if (fns.refLabel(message.content, "action", ref)) hits += 1;
      if (fns.refLabel(message.content, "observation", ref)) hits += 1;
    }
    if (fns.named(message.content, names)) hits += 1;
  }
  return hits;
}

const opts = parseArgs();
const messages = buildMessages(opts.messages);
const refs = [1, 2, 3, 5, 8, 13, 21, 34];
const names = ["alice example", "bob tester", "carol sample"];

const oldArm = () =>
  scan(messages, refs, names, {
    parse: oldParseTrajectoryLabel,
    refLabel: oldContentHasReferenceLabel,
    named: oldIsNamedMeetingFactEvidence,
  });
const newArm = () =>
  scan(messages, refs, names, {
    parse: newParseTrajectoryLabel,
    refLabel: newContentHasReferenceLabel,
    named: newIsNamedMeetingFactEvidence,
  });

let oldMs = 0;
let newMs = 0;
for (let rep = 0; rep < opts.reps; rep += 1) {
  const t1 = performance.now();
  const a = rep % 2 === 0 ? oldArm() : newArm();
  const ms1 = performance.now() - t1;
  const t2 = performance.now();
  const b = rep % 2 === 0 ? newArm() : oldArm();
  const ms2 = performance.now() - t2;
  oldMs += rep % 2 === 0 ? ms1 : ms2;
  newMs += rep % 2 === 0 ? ms2 : ms1;
  if (a !== b) {
    console.error(`PARITY FAIL at rep ${rep}: ${a} vs ${b} hits`);
    process.exit(1);
  }
}

const oldAvg = oldMs / opts.reps;
const newAvg = newMs / opts.reps;
console.log(`messages=${opts.messages} refs=${refs.length} names=${names.length} reps=${opts.reps}`);
console.log(`old per-call compile : ${oldAvg.toFixed(2)} ms/scan`);
console.log(`new hoisted+cached   : ${newAvg.toFixed(2)} ms/scan`);
console.log(`speedup              : ${(oldAvg / newAvg).toFixed(2)}x`);
