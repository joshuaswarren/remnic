/**
 * Explicit-cue transcript-scan benchmark — the per-message `new RegExp`
 * compiles in `explicit-cue-recall.ts`.
 *
 * The labeled-trajectory scan built two RegExps per message
 * (`parseTrajectoryLabel` for Action + Observation), the reference-label
 * checks built one per (message, label, reference number), and the
 * named-meeting-fact check built one per (result, extracted name). The
 * production fast path replaces the trajectory/reference-label regexes with
 * linear prefix scanners and caches compiled name patterns in a bounded map.
 *
 *   - `old`: verbatim pre-change RegExp implementations below.
 *   - `new`: imported production helpers from `explicit-cue-patterns.ts`.
 *
 * An untimed parity pass checks complete `{ step, value }` parse outputs and
 * every individual predicate verdict across both the corpus and whitespace
 * boundary cases before the timed ABBA loop runs.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-cue-patterns.ts
 *        [--messages=N] [--reps=N]
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import process from "node:process";
import {
  type ParsedTrajectoryLabel,
  hasReferenceLabelPrefix,
  matchesAnyMetName,
  parseTrajectoryLabelPrefix,
} from "../src/explicit-cue-patterns.js";

interface Options {
  messages: number;
  reps: number;
}

const USAGE =
  "Usage: tsx packages/remnic-core/scripts/bench-cue-patterns.ts [--messages=<positive-int>] [--reps=<positive-int>]";

function parsePositiveSafeInteger(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    console.error(`Invalid value for --${flag}: ${raw} (expected a positive safe integer)\n${USAGE}`);
    process.exit(2);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    console.error(`Invalid value for --${flag}: ${raw} (expected a positive safe integer)\n${USAGE}`);
    process.exit(2);
  }
  return value;
}

function parseArgs(): Options {
  const opts: Options = { messages: 4000, reps: 9 };
  for (const arg of process.argv.slice(2)) {
    const m = /^--(messages|reps)=(.+)$/.exec(arg);
    if (!m) {
      console.error(`Unsupported argument: ${arg}\n${USAGE}`);
      process.exit(2);
    }
    const key = m[1];
    const value = parsePositiveSafeInteger(m[2], key);
    if (key === "messages") {
      opts.messages = value;
    } else {
      opts.reps = value;
    }
  }
  return opts;
}

// ---------- old arm (verbatim pre-change) ----------

function oldParseNonNegativeIntegerToken(token: string): number | undefined {
  if (token.length === 0) return undefined;
  let value = 0;
  for (const char of token) {
    const code = char.charCodeAt(0);
    if (code < 48 || code > 57) return undefined;
    value = value * 10 + (code - 48);
  }
  return value;
}

function oldParseTrajectoryLabel(content: string, label: "Action" | "Observation"): ParsedTrajectoryLabel | undefined {
  const match = new RegExp(`^\\s*\\[\\s*${label}\\s+(\\d+)\\s*\\]\\s*(?::\\s*)?([\\s\\S]*)$`, "i").exec(content);
  if (!match) return undefined;
  const step = oldParseNonNegativeIntegerToken(match[1] ?? "");
  if (step === undefined) return undefined;
  const value = (match[2] ?? "").trim();
  return { step, value };
}

function oldContentHasReferenceLabel(
  content: string,
  labelKind: "action" | "observation",
  referenceNumber: number
): boolean {
  const label = labelKind === "action" ? "Action" : "Observation";
  const escapedNumber = String(referenceNumber).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*\\[\\s*${label}\\s+${escapedNumber}\\s*\\]\\s*(?::\\s*)?`, "i").test(content);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function oldIsNamedMeetingFactEvidence(content: string, names: readonly string[]): boolean {
  const normalizedContent = content.toLowerCase();
  return names.some((name) =>
    new RegExp(`\\b(?:i\\s+)?met\\s+${escapeRegExp(name.toLowerCase())}\\b`).test(normalizedContent)
  );
}

// ---------- new arm (production helpers) ----------

function newParseTrajectoryLabel(content: string, label: "Action" | "Observation"): ParsedTrajectoryLabel | undefined {
  return parseTrajectoryLabelPrefix(content, label);
}

function newContentHasReferenceLabel(
  content: string,
  labelKind: "action" | "observation",
  referenceNumber: number
): boolean {
  const label = labelKind === "action" ? "Action" : "Observation";
  return hasReferenceLabelPrefix(content, label, referenceNumber);
}

function newIsNamedMeetingFactEvidence(content: string, names: readonly string[]): boolean {
  return matchesAnyMetName(content.toLowerCase(), names);
}

// ---------- corpus + parity + arms ----------

interface Msg {
  role: string;
  content: string;
}

interface ScanFns {
  parse: typeof oldParseTrajectoryLabel;
  refLabel: typeof oldContentHasReferenceLabel;
  named: typeof oldIsNamedMeetingFactEvidence;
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
      out.push({ role: "assistant", content: "I met Alice Example at the standup yesterday" });
    } else {
      out.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `ordinary transcript content line ${i} with some words about the task at hand and details`,
      });
    }
  }
  return out;
}

const WHITESPACE_BOUNDARY_CASES: readonly string[] = [
  `[${" ".repeat(9)}Action 1] open door`,
  `[Action 1]${" ".repeat(9)}: open door`,
  `${" ".repeat(70)}[Observation 2]${" ".repeat(12)}:   saw door`,
  `[Action 3${" ".repeat(10)}]${" ".repeat(10)}:${" ".repeat(10)}pull lever`,
  "[Action 5]:: keep second colon",
  "\u3000\t\n[\u00a0Observation\t\u00a08\n]\u00a0:\u2003multi\nline  ",
  "[Action 13]:",
  "[Action 21]",
  "[Action21] missing space",
  "ordinary text with [Action 1] in the middle",
];

function verifyExactParity(messages: readonly Msg[], refs: readonly number[], names: readonly string[]): void {
  const probeContents: string[] = [...WHITESPACE_BOUNDARY_CASES, ...messages.map((m) => m.content)];
  for (let i = 0; i < probeContents.length; i += 1) {
    const content = probeContents[i];
    assert.deepEqual(
      newParseTrajectoryLabel(content, "Action"),
      oldParseTrajectoryLabel(content, "Action"),
      `Action parse parity mismatch at index ${i}`
    );
    assert.deepEqual(
      newParseTrajectoryLabel(content, "Observation"),
      oldParseTrajectoryLabel(content, "Observation"),
      `Observation parse parity mismatch at index ${i}`
    );
    for (const ref of refs) {
      assert.equal(
        newContentHasReferenceLabel(content, "action", ref),
        oldContentHasReferenceLabel(content, "action", ref),
        `action ref=${ref} parity mismatch at index ${i}`
      );
      assert.equal(
        newContentHasReferenceLabel(content, "observation", ref),
        oldContentHasReferenceLabel(content, "observation", ref),
        `observation ref=${ref} parity mismatch at index ${i}`
      );
    }
    assert.equal(
      newIsNamedMeetingFactEvidence(content, names),
      oldIsNamedMeetingFactEvidence(content, names),
      `named meeting fact parity mismatch at index ${i}`
    );
  }
}

/** Verbatim-shaped scan: trajectory parse + reference-label + name checks. */
function scan(messages: readonly Msg[], refs: readonly number[], names: readonly string[], fns: ScanFns): number {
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

verifyExactParity(messages, refs, names);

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
console.log(`new linear+cached    : ${newAvg.toFixed(2)} ms/scan`);
console.log(`speedup              : ${(oldAvg / newAvg).toFixed(2)}x`);
