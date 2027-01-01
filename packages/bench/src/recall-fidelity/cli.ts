/**
 * CLI surface for the base-model swap replay fidelity gate (G07).
 *
 * `remnic bench replay-fidelity` — replays the frozen Remnic memory fixture
 * for each requested swap model and emits a machine-readable assertion
 * (pass/fail + score) per swap as JSON on stdout. Exit codes: 0 all
 * assertions passed, 1 at least one assertion failed, 2 usage error, 3
 * frozen fixture integrity failure. JSON is the only output format; `--json`
 * is accepted as a no-op so scripts can pass it defensively.
 */

import {
  SWAP_REPLAY_FIDELITY_MODELS,
  type SwapReplayFidelityAssertion,
  type SwapReplayModel,
  buildSwapReplayAssertions,
  normalizeSwapModels,
  roundFidelityScore,
} from "./fidelity.js";
import { type FrozenMemoryFixture, loadFrozenMemoryFixture } from "./frozen-fixture.js";

export const SWAP_REPLAY_FIDELITY_CLI_USAGE =
  "usage: remnic bench replay-fidelity [--model <llama-3-8b|qwen-2-7b>] [--all-swaps] [--min-score <0..1>] [--json]";

export interface SwapReplayFidelityCliResult {
  ok: boolean;
  exitCode: 0 | 1 | 2 | 3;
  message: string;
  assertions: SwapReplayFidelityAssertion[];
}

interface ParsedSwapReplayArgs {
  models?: string[];
  allSwaps: boolean;
  minScore?: number;
  help: boolean;
}

type ParsedSwapReplayArgsResult =
  | { kind: "parsed"; parsed: ParsedSwapReplayArgs }
  | { kind: "invalid"; message: string };

function parseSwapReplayArgs(argv: readonly string[]): ParsedSwapReplayArgsResult {
  const parsed: ParsedSwapReplayArgs = { allSwaps: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      parsed.help = true;
      continue;
    }
    if (token === "--json") {
      // Accepted for script symmetry; JSON is already the only output.
      continue;
    }
    if (token === "--all-swaps") {
      parsed.allSwaps = true;
      continue;
    }
    const isModelFlag = token === "--model" || token.startsWith("--model=");
    const isMinScoreFlag = token === "--min-score" || token.startsWith("--min-score=");
    if (isModelFlag || isMinScoreFlag) {
      const attached = token.includes("=");
      const rawValue = attached ? token.slice(token.indexOf("=") + 1) : argv[index + 1];
      if (!attached) index += 1;
      if (rawValue === undefined || rawValue.length === 0 || rawValue.startsWith("--")) {
        return invalid(isModelFlag ? "--model requires a swap model id" : "--min-score requires a number in [0, 1]");
      }
      if (isModelFlag) {
        parsed.models = parsed.models ?? [];
        parsed.models.push(rawValue);
      } else {
        // Number(" ") is 0, so a whitespace-only value would silently lower
        // the gate to zero; reject it as a usage error instead.
        if (rawValue.trim().length === 0) {
          return invalid("--min-score must be a number in [0, 1], got whitespace");
        }
        const value = Number(rawValue);
        if (!Number.isFinite(value) || value < 0 || value > 1) {
          return invalid(`--min-score must be a number in [0, 1], got "${rawValue}"`);
        }
        parsed.minScore = roundFidelityScore(value);
      }
      continue;
    }
    return invalid(`unknown argument ${token}`);
  }
  if (parsed.allSwaps && (parsed.models?.length ?? 0) > 0) {
    return invalid("--all-swaps cannot be combined with --model; drop one of the two");
  }
  return { kind: "parsed", parsed };
}

function invalid(message: string): ParsedSwapReplayArgsResult {
  return { kind: "invalid", message };
}

/**
 * Runs the swap replay gate: loads the frozen fixture, scores each requested
 * swap model, and reports every assertion. Never throws and never exits —
 * the caller owns stdout and process exit.
 */
export function runSwapReplayFidelityCli(argv: readonly string[]): SwapReplayFidelityCliResult {
  const parsed = parseSwapReplayArgs(argv);
  if (parsed.kind === "invalid") {
    return {
      ok: false,
      exitCode: 2,
      message: `${parsed.message}. ${SWAP_REPLAY_FIDELITY_CLI_USAGE}`,
      assertions: [],
    };
  }
  const { help, minScore, models } = parsed.parsed;
  if (help) {
    return {
      ok: true,
      exitCode: 0,
      message: SWAP_REPLAY_FIDELITY_CLI_USAGE,
      assertions: [],
    };
  }
  const normalized = normalizeSwapModels(models);
  if (normalized.kind === "invalid") {
    return {
      ok: false,
      exitCode: 2,
      message: `${normalized.message}. ${SWAP_REPLAY_FIDELITY_CLI_USAGE}`,
      assertions: [],
    };
  }
  let fixture: FrozenMemoryFixture;
  try {
    fixture = loadFrozenMemoryFixture();
  } catch (error) {
    return {
      ok: false,
      exitCode: 3,
      message: error instanceof Error ? error.message : String(error),
      assertions: [],
    };
  }
  const assertions = buildSwapReplayAssertions(fixture, normalized.models, minScore);
  const passed = assertions.filter((entry) => entry.pass).length;
  const failed = assertions.length - passed;
  return {
    ok: failed === 0,
    exitCode: failed === 0 ? 0 : 1,
    message:
      failed === 0
        ? `recall fidelity: ${passed}/${assertions.length} swap assertions passed against ${fixture.fixtureId}`
        : `recall fidelity: ${failed} of ${assertions.length} swap assertions failed against ${fixture.fixtureId}`,
    assertions,
  };
}

/** The swap models the gate covers, for help text and callers. */
export const SWAP_REPLAY_FIDELITY_CLI_MODELS: readonly SwapReplayModel[] = SWAP_REPLAY_FIDELITY_MODELS;
