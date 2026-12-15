/**
 * Force-extraction helper for the CLI `extract` command (issue #3555).
 *
 * The handler used to print an informational message instead of triggering
 * extraction ("For now, inform the user" — removed by the COS-743 sweep).
 * Extracted from cli.ts so the trigger is testable without commander.
 *
 * Real captures buffer under their session key, not "default" (PR #3668
 * review), so the helper enumerates the buffer's per-key pending counts (the
 * backlog scheduler's liveBufferCounts convention) and drains each key with
 * runExtraction({ bufferKey: key }) — the flush convention
 * (clearAfterExtraction targets the passed bufferKey).
 */

import type { BufferEntryCounts } from "./buffer-turn-helpers.js";
import { type ExtractionScopeGroup, groupTurnsByExtractionScope } from "./buffer-turn-helpers.js";
import { shouldSkipImplicitExtraction } from "./explicit-capture.js";
import { reauthorizeCaptureTurns } from "./orchestration/extraction-capture-reauth.js";
import type { BufferTurn, PluginConfig } from "./types.js";

/** Narrow structural view of the orchestrator surface the CLI needs. */
export interface ExtractCliOrchestrator {
  config: PluginConfig;
  buffer: {
    load(): Promise<void>;
    entryCounts(): Map<string, BufferEntryCounts>;
    getTurns(bufferKey?: string): BufferTurn[];
  };
  runExtraction(
    turns: BufferTurn[],
    options?: {
      bufferKey?: string;
      forceExtractionAttempt?: boolean;
      skipCharThreshold?: boolean;
      skipUserTurnThreshold?: boolean;
      writeNamespaceOverride?: string;
      principalOverride?: string;
      scopeProfileWritePlan?: BufferTurn["scopeProfileWritePlan"] | null;
      clearMatchingTurns?: boolean;
    },
  ): Promise<{ status: string; persistedCount: number; reason?: string }>;
}

type RunExtractionOptions = NonNullable<Parameters<ExtractCliOrchestrator["runExtraction"]>[1]>;

/** The drain's scopeProfileWritePlan rule (buffer-drain-runner.ts): forward a
 *  pinned plan, pass null for a planless group of accepted captures, and omit
 *  the option otherwise. */
function planOptionForGroup(group: ExtractionScopeGroup): Pick<RunExtractionOptions, "scopeProfileWritePlan"> {
  if (group.scopeProfileWritePlan !== undefined) return { scopeProfileWritePlan: group.scopeProfileWritePlan };
  if (group.turns.some((turn) => turn.acceptedCapture === true)) return { scopeProfileWritePlan: null };
  return {};
}

export interface ForceExtractEntryResult {
  key: string;
  status: string;
  persistedCount: number;
  reason?: string;
  error?: string;
}

export interface ForceExtractOutcome {
  kind: "empty" | "run";
  /** Keys whose extraction ran to "completed". */
  drained: number;
  /** Total turns submitted for extraction across all keys. */
  turns: number;
  persistedCount: number;
  entries: ForceExtractEntryResult[];
  /** Entries that were skipped or threw — the CLI exits nonzero on these. */
  failed: ForceExtractEntryResult[];
}

/**
 * Load the buffer and force extraction of every buffered key's turns. Uses
 * the explicit flush-path options (forceExtractionAttempt + skip thresholds)
 * so each run bypasses the char/user-turn gates and the retry backoff,
 * matching the turn-ingestion force-flush convention. A key whose extraction
 * throws is contained: later keys still drain, and the failure is reported.
 */
export async function forceExtractBufferedTurns(
  orchestrator: ExtractCliOrchestrator,
): Promise<ForceExtractOutcome> {
  await orchestrator.buffer.load();
  const keys = [...orchestrator.buffer.entryCounts().keys()];
  const entries: ForceExtractEntryResult[] = [];
  let drained = 0;
  let turns = 0;
  let persistedCount = 0;
  for (const key of keys) {
    const keyTurns = orchestrator.buffer.getTurns(key);
    if (keyTurns.length === 0) continue;
    // Turns buffered under one key can still carry different durable scope
    // pins (namespace / principal / plan / project binding) — extract each
    // scope group under its own pins, the same grouping the drain runner uses.
    const entry: ForceExtractEntryResult = { key, status: "completed", persistedCount: 0 };
    for (const group of groupTurnsByExtractionScope(keyTurns)) {
      // captureMode=explicit (same gate the buffer drain runner applies):
      // ordinary turns are retained, only deliberately accepted captures drain.
      if (shouldSkipImplicitExtraction(orchestrator.config)
        && !group.turns.some((turn) => turn.acceptedCapture === true)) {
        entry.status = "skipped";
        entry.reason = "capture_mode_explicit";
        continue;
      }
      // Fresh authority check at call time (the shared accepted-capture /
      // replay boundary): a namespace grant or scope profile revoked after
      // the turn buffered refuses here — the group stays retained.
      const reauth = reauthorizeCaptureTurns({
        config: orchestrator.config,
        getBufferTurns: (bufferKey) => orchestrator.buffer.getTurns(bufferKey),
        bufferKey: key,
        effectiveTurns: group.turns,
        scopeProfileWritePlan: group.scopeProfileWritePlan,
        principalOverride: group.principalOverride,
        // Soft-skip like a background drain: refusal is reported, turns keep.
        failOnExtractionFailure: false,
      });
      if (reauth.kind === "deliver") {
        // Same guard as the run-result arm: an earlier failure outranks a
        // later group's skip so the entry reports the worst outcome.
        if (reauth.error || entry.status === "completed") {
          entry.status = reauth.error ? "failed" : "skipped";
          entry.reason = reauth.skipReason;
          if (reauth.error) entry.error = String(reauth.error);
        }
        continue;
      }
      turns += group.turns.length;
      try {
        const result = await orchestrator.runExtraction(reauth.effectiveTurns, {
          bufferKey: key,
          forceExtractionAttempt: true,
          skipCharThreshold: true,
          skipUserTurnThreshold: true,
          // Per-group runs are not a prefix of the buffer window — clear by
          // turn identity so extracted turns are never left buffered while
          // the entry reports drained (#3668 review).
          clearMatchingTurns: true,
          writeNamespaceOverride: group.writeNamespaceOverride,
          principalOverride: group.principalOverride,
          ...(reauth.effectiveScopePlan !== group.scopeProfileWritePlan
            ? { scopeProfileWritePlan: reauth.effectiveScopePlan ?? null }
            : planOptionForGroup(group)),
        });
        persistedCount += result.persistedCount;
        entry.persistedCount += result.persistedCount;
        if (result.status !== "completed" && entry.status === "completed") {
          entry.status = result.status;
          entry.reason = result.reason;
        }
      } catch (err) {
        // Per-group containment: a throwing group fails the key's entry but
        // the remaining groups and keys still drain.
        entry.status = "failed";
        entry.error = String(err);
      }
    }
    if (entry.status === "completed") drained++;
    entries.push(entry);
  }
  if (entries.length === 0) {
    return { kind: "empty", drained: 0, turns: 0, persistedCount: 0, entries: [], failed: [] };
  }
  return {
    kind: "run",
    drained,
    turns,
    persistedCount,
    entries,
    failed: entries.filter((e) => e.status !== "completed"),
  };
}
