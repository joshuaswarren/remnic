/**
 * `remnic backfill` CLI runner — one implementation shared by the standalone
 * `remnic` binary and tests (mirrors `runLocationCliCommand`).
 *
 *   remnic backfill [--source <id>] [--dir <path>] [--limit <n>] [--dry-run] [--json]
 *   remnic backfill check --questions <file> [--baseline] [--json]
 *
 * The runner never boots an orchestrator itself: the caller provides `ingest`
 * (bulk-import dispatch) and `recall` (one recall's text corpus) hooks so the
 * same planning, state, and scoring code runs against any host.
 */

import type { ImportTurn } from "../bulk-import/types.js";
import { planBackfill } from "./plan.js";
import { scoreBackfillRecall, baselineFromScore, computeRecallDelta, loadBackfillQuestions } from "./recall-check.js";
import { executeBackfillPlan, type BackfillReplayReport } from "./replay.js";
import { discoverBackfillSessions } from "./sources.js";
import { loadBackfillState, saveBackfillState } from "./state.js";
import {
  BACKFILL_SOURCE_IDS,
  isBackfillSourceId,
  type BackfillPlan,
  type BackfillSourceId,
} from "./types.js";

export const BACKFILL_USAGE = `remnic backfill [options]
  Replay past session histories (Hermes / OpenClaw / Claude Code / Codex) into
  Remnic memory so recall covers conversations from before Remnic was installed.

  --source <id>                hermes | openclaw | claude | codex (repeatable or comma-
                               separated; default: all)
  --dir <path>                 Scan this directory instead of the host default locations
  --limit <n>                  Import at most n sessions this run (re-run to resume)
  --include-system-sources     Also replay Hermes cron / subagent / delegate / batch sessions
  --dry-run                    Show what would be imported; changes nothing
  --json                       Machine-readable output
  --help                       Show this help

remnic backfill check --questions <file> [--baseline] [--json]
  Score recall over a question set (a JSON array of {question, answer, language?})
  and report the before/after recall delta for a backfill.

  --questions <file>           Question set file (any language)
  --baseline                   Record the current score as the before-import baseline
  --json                       Machine-readable output
  --help                       Show this help
`;

export interface BackfillCliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface BackfillCliDeps {
  homeDir: string;
  memoryDir: string;
  io: BackfillCliIo;
  /** Dispatches one session's turns into Remnic; required for non-dry-run imports. */
  ingest?: (turns: ImportTurn[]) => Promise<void>;
  /** Runs one recall and returns the recalled text corpus; required for `check`. */
  recall?: (question: string) => Promise<readonly string[]>;
  now?: () => Date;
}

const IMPORT_BOOLEAN_FLAGS = {
  "--dry-run": true,
  "--json": true,
  "--include-system-sources": true,
  "--help": true,
  "-h": true,
} satisfies Record<string, true>;
const IMPORT_VALUE_FLAGS = {
  "--source": true,
  "--dir": true,
  "--limit": true,
} satisfies Record<string, true>;
const CHECK_BOOLEAN_FLAGS = {
  "--json": true,
  "--baseline": true,
  "--help": true,
  "-h": true,
} satisfies Record<string, true>;
const CHECK_VALUE_FLAGS = { "--questions": true } satisfies Record<string, true>;

interface ParsedBackfillFlags {
  booleanFlags: Set<string>;
  valueFlags: Map<string, string[]>;
  positional: string[];
}

function parseBackfillFlags(
  args: readonly string[],
  booleanFlagNames: Record<string, true>,
  valueFlagNames: Record<string, true>,
): ParsedBackfillFlags {
  const booleanFlags = new Set<string>();
  const valueFlags = new Map<string, string[]>();
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (Object.hasOwn(booleanFlagNames, arg)) {
      booleanFlags.add(arg);
      continue;
    }
    if (Object.hasOwn(valueFlagNames, arg)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      const existing = valueFlags.get(arg) ?? [];
      existing.push(value);
      valueFlags.set(arg, existing);
      index += 1;
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    throw new Error(`unknown flag '${arg}' — see \`remnic backfill --help\``);
  }
  return { booleanFlags, valueFlags, positional };
}

function flagValue(parsed: ParsedBackfillFlags, flag: string): string | undefined {
  const values = parsed.valueFlags.get(flag);
  return values === undefined ? undefined : values[values.length - 1];
}

function resolveBackfillSources(raw: string[] | undefined): BackfillSourceId[] {
  if (raw === undefined || raw.length === 0) return [...BACKFILL_SOURCE_IDS];
  const resolved: BackfillSourceId[] = [];
  for (const chunk of raw) {
    for (const part of chunk.split(",")) {
      const name = part.trim();
      if (name === "all") {
        for (const source of BACKFILL_SOURCE_IDS) {
          if (!resolved.includes(source)) resolved.push(source);
        }
        continue;
      }
      if (!isBackfillSourceId(name)) {
        throw new Error(
          `unknown source '${name}' — expected hermes, openclaw, claude, codex, or all`,
        );
      }
      if (!resolved.includes(name)) resolved.push(name);
    }
  }
  return resolved;
}

function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`--limit must be a positive integer (got '${raw}')`);
  }
  return value;
}

function formatPercent(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

function signedInteger(value: number): string {
  return value >= 0 ? `+${value}` : `${value}`;
}

function renderPlan(io: BackfillCliIo, plan: BackfillPlan, dryRun: boolean): void {
  const totals = plan.totals;
  const header = dryRun
    ? `backfill dry run — nothing was written: ${totals.sessionsPlanned} session(s), ${totals.turnsPlanned} turn(s) to replay`
    : `backfill plan: ${totals.sessionsPlanned} session(s), ${totals.turnsPlanned} turn(s) to replay`;
  io.stdout(`${header}\n`);
  io.stdout(
    `  scanned ${totals.sessionsScanned} session(s); skipped ${totals.sessionsSkipped}; ` +
      `${totals.turnsSkipped} turn(s) already sent\n`,
  );
  for (const session of plan.sessions) {
    const skipped = session.skippedTurns > 0 ? `, ${session.skippedTurns} already sent` : "";
    io.stdout(`  ${session.source} ${session.sessionId}: ${session.turns.length} turn(s)${skipped}\n`);
  }
  for (const skipped of plan.skippedSessions) {
    io.stdout(`  skipped ${skipped.source} ${skipped.sessionId}: ${skipped.reason}\n`);
  }
}

function renderReplay(io: BackfillCliIo, replay: BackfillReplayReport | undefined): void {
  if (replay === undefined) return;
  io.stdout(
    `backfill: imported ${replay.sessionsImported} session(s), ${replay.turnsImported} turn(s)\n`,
  );
  if (replay.sessionsFailed > 0) {
    io.stdout(`backfill: ${replay.sessionsFailed} session(s) failed to import:\n`);
    for (const failure of replay.failures) {
      io.stdout(`  ${failure.source} ${failure.sessionId}: ${failure.error}\n`);
    }
  }
}

async function runBackfillImportCommand(
  deps: BackfillCliDeps,
  args: readonly string[],
): Promise<number> {
  const parsed = parseBackfillFlags(args, IMPORT_BOOLEAN_FLAGS, IMPORT_VALUE_FLAGS);
  if (parsed.booleanFlags.has("--help") || parsed.booleanFlags.has("-h")) {
    deps.io.stdout(BACKFILL_USAGE);
    return 0;
  }
  if (parsed.positional.length > 0) {
    throw new Error(`unexpected argument '${parsed.positional[0]}' — see \`remnic backfill --help\``);
  }
  const sources = resolveBackfillSources(parsed.valueFlags.get("--source"));
  const dir = flagValue(parsed, "--dir");
  const limit = parseLimit(flagValue(parsed, "--limit"));
  const dryRun = parsed.booleanFlags.has("--dry-run");
  const json = parsed.booleanFlags.has("--json");
  const includeSystemSources = parsed.booleanFlags.has("--include-system-sources");

  const loadedState = await loadBackfillState(deps.memoryDir);
  if (loadedState.warning !== undefined) deps.io.stderr(`backfill: ${loadedState.warning}\n`);
  const state = loadedState.state;

  const discoveryOptions: Parameters<typeof discoverBackfillSessions>[0] = {
    homeDir: deps.homeDir,
    sources,
    includeSystemSources,
  };
  if (dir !== undefined) discoveryOptions.dir = dir;
  const discovered = await discoverBackfillSessions(discoveryOptions);
  for (const failure of discovered.malformedSessionFiles) {
    deps.io.stderr(`backfill: skipped unreadable session file ${failure.path}: ${failure.error}\n`);
  }

  const plan = planBackfill(discovered.sessions, state, limit === undefined ? {} : { limit });

  let replay: BackfillReplayReport | undefined;
  if (!dryRun) {
    if (deps.ingest === undefined) {
      throw new Error("this Remnic install cannot write memories — no orchestrator is available");
    }
    const now = deps.now ?? (() => new Date());
    replay = await executeBackfillPlan(plan, {
      ingest: deps.ingest,
      state,
      persist: async (nextState) => {
        await saveBackfillState(deps.memoryDir, nextState);
      },
      now,
    });
  }

  if (json) {
    deps.io.stdout(`${JSON.stringify({ dryRun, plan, replay: replay ?? null }, null, 2)}\n`);
  } else {
    renderPlan(deps.io, plan, dryRun);
    renderReplay(deps.io, replay);
    if (plan.sessions.length > 0) {
      deps.io.stdout(
        "next: run `remnic backfill check --questions <file>` to score the before/after recall delta\n",
      );
    }
  }
  return replay !== undefined && replay.sessionsFailed > 0 ? 1 : 0;
}

function renderLanguageTallies(
  io: BackfillCliIo,
  byLanguage: Record<string, { hits: number; total: number }>,
): void {
  for (const language of Object.keys(byLanguage).sort()) {
    const tally = byLanguage[language];
    io.stdout(`  ${language}: ${tally.hits}/${tally.total}\n`);
  }
}

async function runBackfillCheckCommand(
  deps: BackfillCliDeps,
  args: readonly string[],
): Promise<number> {
  const parsed = parseBackfillFlags(args, CHECK_BOOLEAN_FLAGS, CHECK_VALUE_FLAGS);
  if (parsed.booleanFlags.has("--help") || parsed.booleanFlags.has("-h")) {
    deps.io.stdout(BACKFILL_USAGE);
    return 0;
  }
  if (parsed.positional.length > 0) {
    throw new Error(
      `unexpected argument '${parsed.positional[0]}' — see \`remnic backfill --help\``,
    );
  }
  const questionsPath = flagValue(parsed, "--questions");
  if (questionsPath === undefined) {
    throw new Error(
      "`remnic backfill check` needs --questions <file> (a JSON array of {question, answer, language?})",
    );
  }
  if (deps.recall === undefined) {
    throw new Error("this Remnic install cannot run recall checks — no orchestrator is available");
  }
  const json = parsed.booleanFlags.has("--json");
  const recordBaseline = parsed.booleanFlags.has("--baseline");
  const questions = await loadBackfillQuestions(questionsPath);
  const score = await scoreBackfillRecall(questions, deps.recall);
  const loadedState = await loadBackfillState(deps.memoryDir);
  if (loadedState.warning !== undefined) deps.io.stderr(`backfill: ${loadedState.warning}\n`);
  const state = loadedState.state;
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();

  if (recordBaseline) {
    state.recallBaselines[score.questionsHash] = baselineFromScore(score, nowIso);
    await saveBackfillState(deps.memoryDir, state);
    if (json) {
      deps.io.stdout(
        `${JSON.stringify(
          { questionsHash: score.questionsHash, baseline: state.recallBaselines[score.questionsHash], current: score },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    deps.io.stdout(
      `backfill check: recorded baseline ${score.hits}/${score.total} (${formatPercent(score.rate)}) ` +
        `over ${score.total} question(s) [${score.questionsHash}]\n`,
    );
    renderLanguageTallies(deps.io, score.byLanguage);
    return 0;
  }

  const baseline = state.recallBaselines[score.questionsHash];
  const report = computeRecallDelta(score.questionsHash, baseline, score);
  if (json) {
    deps.io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }
  if (baseline === undefined) {
    deps.io.stdout(
      `backfill check: recall ${score.hits}/${score.total} (${formatPercent(score.rate)}) over ` +
        `${score.total} question(s) [${score.questionsHash}]; no baseline recorded — run ` +
        "`remnic backfill check --questions <file> --baseline` before a backfill to measure the gain\n",
    );
    renderLanguageTallies(deps.io, score.byLanguage);
    return 0;
  }
  const delta = report.delta ?? { hits: 0, rate: 0 };
  deps.io.stdout(
    `backfill check: recall ${baseline.hits}/${baseline.total} → ${score.hits}/${score.total} ` +
      `(${signedInteger(delta.hits)} hits, ${signedInteger(Math.round(delta.rate * 100))} pts) ` +
      `over ${score.total} question(s) [${score.questionsHash}]\n`,
  );
  for (const language of Object.keys(score.byLanguage).sort()) {
    const before = Object.hasOwn(baseline.byLanguage, language)
      ? baseline.byLanguage[language]
      : undefined;
    const after = score.byLanguage[language];
    const beforeText = before === undefined ? "n/a" : `${before.hits}/${before.total}`;
    deps.io.stdout(`  ${language}: ${beforeText} → ${after.hits}/${after.total}\n`);
  }
  return 0;
}

export async function runBackfillCliCommand(
  deps: BackfillCliDeps,
  args: readonly string[],
): Promise<number> {
  const [command, ...rest] = args;
  try {
    if (command === undefined) return await runBackfillImportCommand(deps, []);
    if (command === "help" || command === "--help" || command === "-h") {
      deps.io.stdout(BACKFILL_USAGE);
      return 0;
    }
    if (command === "check") return await runBackfillCheckCommand(deps, rest);
    if (command.startsWith("--")) return await runBackfillImportCommand(deps, args);
    throw new Error(`unknown subcommand '${command}' — see \`remnic backfill --help\``);
  } catch (error) {
    deps.io.stderr(`backfill: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
