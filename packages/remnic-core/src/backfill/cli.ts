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
import { planBackfill, type PlanBackfillOptions } from "./plan.js";
import { scoreBackfillRecall, baselineFromScore, computeRecallDelta, loadBackfillQuestions } from "./recall-check.js";
import { executeBackfillPlan, type BackfillReplayReport } from "./replay.js";
import { discoverBackfillSessions } from "./sources.js";
import {
  acquireBackfillRunLock,
  loadBackfillState,
  saveBackfillState,
} from "./state.js";
import {
  BACKFILL_SOURCE_IDS,
  isBackfillSourceId,
  type BackfillPlan,
  type BackfillSourceId,
  type BackfillState,
} from "./types.js";

export const BACKFILL_USAGE = `remnic backfill [options]
  Replay past session histories (Hermes / OpenClaw / Claude Code / Codex) into
  Remnic memory so recall covers conversations from before Remnic was installed.

  --source <id>                hermes | openclaw | claude | codex (repeatable or comma-
                               separated; default: all)
  --dir <path>                 Scan this directory instead of the host default locations
  --limit <n>                  Import at most n sessions this run (re-run to resume)
  --since <date>               Only sessions started on/after this date (e.g. 2026-01-15)
  --until <date>               Only sessions started before this date — use with the
                               provider-switch date to avoid re-importing sessions the
                               current provider already saw live
  --include-system-sources     Also replay Hermes cron / subagent / delegate / batch sessions
  --include-live-sessions      Also replay sessions started after the first import —
                               the seen-live skip assumes live ingestion covered them;
                               use this when replaying a copied log or a store without
                               continuous live ingestion
  --dry-run                    Show what would be imported; changes nothing
  --json                       Machine-readable output
  --help                       Show this help

remnic backfill status [--dir <path>] [--json]
  Show what the backfill knows: sessions imported, turns sent, when the first
  import started, and what a new run would still replay.

remnic backfill check --questions <file> [--baseline] [--json]
  Score recall over a question set (a JSON array of {question, answer, language?})
  and report the before/after recall delta for a backfill.

  --questions <file>           Question set file (any language)
  --baseline                   Record the current score as the before-import baseline
  --json                       Machine-readable output
  --help                       Show this help

Only one backfill mutates state at a time: an import takes the run lock for
its whole replay, and a \`check --baseline\` takes it for its write. A second
mutator is refused, never queued — a crashed run's lock is reclaimed once its
recorded pid is gone.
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
  "--include-live-sessions": true,
  "--help": true,
  "-h": true,
} satisfies Record<string, true>;
const IMPORT_VALUE_FLAGS = {
  "--source": true,
  "--dir": true,
  "--limit": true,
  "--since": true,
  "--until": true,
} satisfies Record<string, true>;
const CHECK_BOOLEAN_FLAGS = {
  "--json": true,
  "--baseline": true,
  "--help": true,
  "-h": true,
} satisfies Record<string, true>;
const CHECK_VALUE_FLAGS = { "--questions": true } satisfies Record<string, true>;
const STATUS_BOOLEAN_FLAGS = {
  "--json": true,
  "--help": true,
  "-h": true,
} satisfies Record<string, true>;
const STATUS_VALUE_FLAGS = { "--dir": true } satisfies Record<string, true>;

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

function parseDateFlag(flag: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (Number.isNaN(Date.parse(raw))) {
    throw new Error(`${flag} must be a parseable date (got '${raw}' — e.g. 2026-01-15)`);
  }
  return raw;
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
  const since = parseDateFlag("--since", flagValue(parsed, "--since"));
  const until = parseDateFlag("--until", flagValue(parsed, "--until"));
  const dryRun = parsed.booleanFlags.has("--dry-run");
  const json = parsed.booleanFlags.has("--json");
  const includeSystemSources = parsed.booleanFlags.has("--include-system-sources");
  const includeLiveSessions = parsed.booleanFlags.has("--include-live-sessions");

  if (!dryRun && deps.ingest === undefined) {
    throw new Error("this Remnic install cannot write memories — no orchestrator is available");
  }

  // Load, discover, plan and replay inside the run lock: another mutator
  // finishing between the state load and the replay's persist would leave
  // this run persisting a stale whole-file snapshot over fresh marks.
  const runLock = dryRun ? undefined : await acquireBackfillRunLock(deps.memoryDir);
  let plan: BackfillPlan;
  let replay: BackfillReplayReport | undefined;
  try {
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

    const planOptions: PlanBackfillOptions = {};
    if (limit !== undefined) planOptions.limit = limit;
    if (since !== undefined) planOptions.since = since;
    if (until !== undefined) planOptions.until = until;
    if (includeLiveSessions) planOptions.includeLiveSessions = true;
    plan = planBackfill(discovered.sessions, state, planOptions);

    if (!dryRun && deps.ingest !== undefined) {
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
  } finally {
    await runLock?.release();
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

async function runBackfillStatusCommand(
  deps: BackfillCliDeps,
  args: readonly string[],
): Promise<number> {
  const parsed = parseBackfillFlags(args, STATUS_BOOLEAN_FLAGS, STATUS_VALUE_FLAGS);
  if (parsed.booleanFlags.has("--help") || parsed.booleanFlags.has("-h")) {
    deps.io.stdout(BACKFILL_USAGE);
    return 0;
  }
  if (parsed.positional.length > 0) {
    throw new Error(`unexpected argument '${parsed.positional[0]}' — see \`remnic backfill --help\``);
  }
  const json = parsed.booleanFlags.has("--json");
  const dir = flagValue(parsed, "--dir");

  const loadedState = await loadBackfillState(deps.memoryDir);
  if (loadedState.warning !== undefined) deps.io.stderr(`backfill: ${loadedState.warning}\n`);
  const state = loadedState.state;

  const discoveryOptions: Parameters<typeof discoverBackfillSessions>[0] = {
    homeDir: deps.homeDir,
    sources: [...BACKFILL_SOURCE_IDS],
  };
  if (dir !== undefined) discoveryOptions.dir = dir;
  const discovered = await discoverBackfillSessions(discoveryOptions);
  for (const failure of discovered.malformedSessionFiles) {
    deps.io.stderr(`backfill: skipped unreadable session file ${failure.path}: ${failure.error}\n`);
  }
  const plan = planBackfill(discovered.sessions, state);

  const importedBySource: Record<string, number> = {};
  let importedTotal = 0;
  let lastImportAt: string | undefined;
  for (const [source, bucket] of Object.entries(state.importedSessions)) {
    const stamps = Object.values(bucket);
    importedBySource[source] = stamps.length;
    importedTotal += stamps.length;
    for (const stamp of stamps) {
      if (lastImportAt === undefined || stamp > lastImportAt) lastImportAt = stamp;
    }
  }
  const totals = plan.totals;
  const skippedByReason: Record<string, number> = {};
  for (const skipped of plan.skippedSessions) {
    skippedByReason[skipped.reason] = (skippedByReason[skipped.reason] ?? 0) + 1;
  }

  if (json) {
    deps.io.stdout(
      `${JSON.stringify(
        {
          memoryDir: deps.memoryDir,
          firstImportAt: state.firstImportAt ?? null,
          lastImportAt: lastImportAt ?? null,
          importedSessions: { total: importedTotal, bySource: importedBySource },
          turnFingerprints: state.turnFingerprints.length,
          recallBaselines: Object.keys(state.recallBaselines).length,
          remaining: totals,
          skippedByReason,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  deps.io.stdout(`backfill status — ${deps.memoryDir}\n`);
  deps.io.stdout(
    `  imported: ${importedTotal} session(s)` +
      (importedTotal > 0 ? ` (${Object.entries(importedBySource).map(([k, v]) => `${k} ${v}`).join(", ")})` : "") +
      `, ${state.turnFingerprints.length} turn fingerprint(s)\n`,
  );
  if (state.firstImportAt !== undefined) {
    deps.io.stdout(
      `  first import started ${state.firstImportAt}` +
        (lastImportAt !== undefined ? `; last session marked ${lastImportAt}` : "") +
        " — sessions that began after the first import ran live and are skipped\n",
    );
  } else {
    deps.io.stdout("  no import yet — every replayable session is new\n");
  }
  deps.io.stdout(
    `  remaining: ${totals.sessionsPlanned} session(s), ${totals.turnsPlanned} turn(s) ` +
      `(${totals.sessionsScanned} scanned, ${totals.sessionsSkipped} skipped` +
      (Object.keys(skippedByReason).length > 0
        ? `: ${Object.entries(skippedByReason).map(([k, v]) => `${k} ${v}`).join(", ")}`
        : "") +
      ")\n",
  );
  return 0;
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
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();

  if (recordBaseline) {
    // The baseline write mutates the same whole-file state an import owns —
    // take the run lock and load inside it so the merge never clobbers marks
    // an in-progress replay just made.
    const runLock = await acquireBackfillRunLock(deps.memoryDir);
    let state: BackfillState;
    try {
      const loadedState = await loadBackfillState(deps.memoryDir);
      if (loadedState.warning !== undefined) deps.io.stderr(`backfill: ${loadedState.warning}\n`);
      state = loadedState.state;
      state.recallBaselines[score.questionsHash] = baselineFromScore(score, nowIso);
      await saveBackfillState(deps.memoryDir, state);
    } finally {
      await runLock.release();
    }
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

  const loadedState = await loadBackfillState(deps.memoryDir);
  if (loadedState.warning !== undefined) deps.io.stderr(`backfill: ${loadedState.warning}\n`);
  const baseline = loadedState.state.recallBaselines[score.questionsHash];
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
    if (command === "status") return await runBackfillStatusCommand(deps, rest);
    if (command.startsWith("--")) return await runBackfillImportCommand(deps, args);
    throw new Error(`unknown subcommand '${command}' — see \`remnic backfill --help\``);
  } catch (error) {
    deps.io.stderr(`backfill: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
