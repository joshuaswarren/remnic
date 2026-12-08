/**
 * `remnic extraction replay-skipped` — re-ingest turns the COS-825 oversize
 * skip excluded from LLM extraction.
 *
 * Reads the durable JSONL skip log for one UTC day, recovers each turn's
 * content from its transcript file (extraction-skip-replay.ts), and re-ingests
 * through the immediate replay path — which bypasses the oversize skip — so
 * the turns finally reach extraction. Same out-of-daemon boot as `remnic
 * buffer drain` / `remnic import`: the caller passes the resolved config and
 * memory dirs; this process owns extraction.
 */

import fs from "node:fs";
import path from "node:path";

import { Orchestrator, parseConfig, resolveRemnicConfigRecord } from "@remnic/core";
import {
  type ExtractionSkipRecord,
  type RecoveredSkipTurn,
  type ReplayCompletionEntry,
  appendReplayCompletions,
  parseSkipLogLine,
  recoverSkippedTurns,
  replayRecordKey,
  skipLogDirFor,
} from "@remnic/core/extraction-skip-replay.js";

export const EXTRACTION_REPLAY_USAGE =
  "usage: remnic extraction replay-skipped --date YYYY-MM-DD [--limit N] [--dry-run]";

export interface ExtractionReplayDeps {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  configPath: string;
  memoryDir: string;
}

interface ReplayArgs {
  date: string;
  limit?: number;
  dryRun: boolean;
}

function parseArgs(argv: readonly string[]): ReplayArgs | null {
  const args: ReplayArgs = { date: "", dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (arg === "--date" && value) {
      args.date = value;
      index += 1;
    } else if (arg === "--limit" && value) {
      // Review P1: parseInt silently truncates 3.7/1e3/5junk; require a
      // plain decimal integer so the replayed batch is exactly what the
      // operator typed or the command fails with the usage line.
      if (!/^\d+$/.test(value.trim())) return null;
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed <= 0) return null;
      args.limit = parsed;
      index += 1;
    } else if (arg === "--dry-run") {
      args.dryRun = true;
    } else {
      return null;
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date)) return null;
  return args;
}

/** What one day's skip log yielded on disk. */
interface LoadedSkipLog {
  records: ExtractionSkipRecord[];
  malformed: number;
  /** Set when the log exists but could not be read (permissions, I/O). */
  readError?: string;
}

function loadRecords(logPath: string): LoadedSkipLog {
  let raw: string;
  try {
    raw = fs.readFileSync(logPath, "utf8");
  } catch (err) {
    // SAFETY: fs errors carry the POSIX code on the ErrnoException shape; the
    // guard only reads `code` and tolerates any non-conforming error.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { records: [], malformed: 0 };
    return { records: [], malformed: 0, readError: err instanceof Error ? err.message : String(err) };
  }
  const records: ExtractionSkipRecord[] = [];
  let malformed = 0;
  for (const line of raw.split("\n")) {
    const record = parseSkipLogLine(line);
    if (record === null) {
      if (line.trim().length > 0) malformed += 1;
      continue;
    }
    records.push(record);
  }
  return { records, malformed };
}

export async function runExtractionReplay(argv: readonly string[], deps: ExtractionReplayDeps): Promise<number> {
  const args = parseArgs(argv);
  if (args === null) {
    deps.stderr(EXTRACTION_REPLAY_USAGE);
    return 2;
  }

  const logPath = path.join(skipLogDirFor(deps.memoryDir), `${args.date}.jsonl`);
  const allRecords = loadRecords(logPath);
  const readError = allRecords.readError;
  const malformed = allRecords.malformed;
  // Keys carry the pins AND the recorded scope-profile id: one
  // principal's (or one profile's) marker must not drop another's
  // identical pending record from the pending set.
  const replayed = new Set(
    allRecords.records.filter((r) => r.reason === "replayed" && r.contentFingerprint !== undefined).map(replayRecordKey)
  );
  const pending = allRecords.records.filter(
    (r) => r.reason === "oversize" && (r.contentFingerprint === undefined || !replayed.has(replayRecordKey(r)))
  );
  const records = pending;
  if (readError !== undefined) {
    // A log that exists but cannot be read is NOT an empty log: proceeding
    // would report a bogus all-clear.
    deps.stderr(`cannot read ${logPath}: ${readError}`);
    return 1;
  }
  if (records.length === 0) {
    deps.stdout(
      `no skipped-turn records for ${args.date} at ${logPath}${malformed > 0 ? ` (${malformed} malformed lines ignored)` : ""}`
    );
    return 0;
  }
  const selected = args.limit === undefined ? records : records.slice(0, args.limit);

  const { recovered, unresolved, alreadyReplayed } = await recoverSkippedTurns(selected);
  deps.stdout(
    `replay ${args.date}: ${records.length} skipped-turn records, ${recovered.length} recovered from transcripts, ${unresolved.length} unresolved, ${malformed} malformed log lines`
  );
  for (const miss of unresolved) {
    deps.stderr(
      `unresolved: session=${miss.sessionKey} timestamp=${miss.timestamp} charLength=${miss.charLength} transcript=${miss.transcriptPath}`
    );
  }
  if (args.dryRun || recovered.length === 0) {
    if (alreadyReplayed.length > 0) {
      deps.stdout(
        `${alreadyReplayed.length} record(s) already replayed — nothing to do${unresolved.length > 0 ? `, ${unresolved.length} unresolved` : ""}`
      );
    }
    return unresolved.length > 0 ? 1 : 0;
  }

  const raw = fs.existsSync(deps.configPath) ? JSON.parse(fs.readFileSync(deps.configPath, "utf8")) : {};
  const config = parseConfig(resolveRemnicConfigRecord(raw));
  config.memoryDir = deps.memoryDir;
  const orchestrator = new Orchestrator(config);
  await orchestrator.initialize();
  await orchestrator.deferredReady;

  try {
    // codex round 4: with namespaces off, an explicit writeNamespaceOverride
    // would silently fall back to the default store and move private content
    // across namespace boundaries. A pin to the DEFAULT namespace routes to
    // the same store and is safe; foreign pins are rejected instead.
    const namespacesEnabled = config.namespacesEnabled === true;
    const groups = new Map<
      string,
      { namespace?: string; principal?: string; records: ExtractionSkipRecord[]; turns: RecoveredSkipTurn["turn"][] }
    >();
    for (const { record, turn } of recovered) {
      // Profile id joins the key: two profiles sharing a namespace must not
      // share one re-authorization (each group resolves its own scope plan).
      const key = `${record.writeNamespace ?? ""}\u0000${record.principalOverride ?? ""}\u0000${record.scopeProfileIdentity?.profileId ?? ""}`;
      const group = groups.get(key) ?? { records: [], turns: [] };
      if (record.writeNamespace !== undefined) group.namespace = record.writeNamespace;
      if (record.principalOverride !== undefined) group.principal = record.principalOverride;
      group.records.push(record);
      group.turns.push(turn);
      groups.set(key, group);
    }
    // codex round 4b: captureMode=explicit makes ingestReplayBatch silently
    // drop implicit extraction — replaying here would report success while
    // extracting nothing. Refuse instead.
    if (config.captureMode === "explicit") {
      deps.stderr(
        "refusing replay: captureMode=explicit suppresses implicit extraction for re-ingested turns; switch the capture mode before replaying skipped turns"
      );
      return 1;
    }
    let failures = 0;
    const completedEntries: ReplayCompletionEntry[] = [];
    for (const group of groups.values()) {
      const label = group.namespace ?? "(default)";
      const foreignPin = group.namespace !== undefined && group.namespace !== config.defaultNamespace;
      if (foreignPin && !namespacesEnabled) {
        failures += 1;
        deps.stderr(
          `refusing ${group.turns.length} turns pinned to namespace=${group.namespace}: namespaces are disabled in this config; enable them before replay so content keeps its storage routing`
        );
        continue;
      }
      try {
        const ingestOptions: Parameters<Orchestrator["ingestReplayBatch"]>[1] = {
          extractionMode: "immediate",
          archiveLcm: false,
          // Review major: a failed extraction used to resolve quietly, the
          // group's records were marked replayed, and the turns were never
          // extracted. Propagate the failure so the markers only cover
          // groups whose extraction actually ran.
          failOnExtractionFailure: true,
        };
        if (group.namespace !== undefined) ingestOptions.writeNamespaceOverride = group.namespace;
        if (group.principal !== undefined) ingestOptions.principalOverride = group.principal;
        await orchestrator.ingestReplayBatch(group.turns, ingestOptions);
        // Persist completion identity in the ledger itself: a retry of the
        // same day skips these records instead of re-extracting them. The
        // pins ride on each marker so one principal's completion never
        // clears another principal's identical pending record.
        for (const record of group.records) {
          if (record.contentFingerprint !== undefined) {
            completedEntries.push({
              fingerprint: record.contentFingerprint,
              principalOverride: record.principalOverride,
              writeNamespace: record.writeNamespace,
              scopeProfileIdentity: record.scopeProfileIdentity,
            });
          }
        }
        deps.stdout(`reingested ${group.turns.length} turns into namespace=${label}`);
      } catch (err) {
        failures += 1;
        deps.stderr(`reingest failed for namespace=${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (completedEntries.length > 0) {
      await appendReplayCompletions(logPath, completedEntries);
      deps.stdout(`marked ${completedEntries.length} records replayed in the ledger`);
    }
    // Unresolved records count as failure in a real replay too: scripts use
    // the exit status to decide whether recovery COMPLETED (codex round 2).
    return failures > 0 || unresolved.length > 0 ? 1 : 0;
  } finally {
    await orchestrator.destroy().catch(() => {});
  }
}
