/** Buffered durable replay ingest (#3368 split from turn-ingestion.ts — 1200-line ratchet). */

import path from "node:path";

import { ReplayAdmissionRefusedError, StorageTargetRequiredError } from "../buffer-admission.js";
import type { BoundedAdmissionRefusal } from "../buffer-add-turns-bounded.js";
import { observeTranscriptFingerprint, observeTranscriptSessionKey } from "../access-observe-transcript.js";
import { isOversizeTurnSkipped, recordSkippedOversizeTurns, type SkippedOversizeTurn } from "../extraction-oversize-skip.js";
import { log } from "../logger.js";
import { resolveNamespaceCapabilities } from "../capabilities.js";
import type { BufferTurn, CodingContext } from "../types.js";
import type { ResolvedScopeProfilePlan } from "../namespaces/scope-profiles.js";
import { promoteInstantRulesForLiveTurns } from "../correction/instant-rule-access.js";
import { queueBufferedCaptureScopeGroups } from "./extraction-task-queueing.js";
import type { TurnIngestionDeps } from "./turn-ingestion.js";

export async function ingestReplayBatchBuffered(
  deps: Pick<TurnIngestionDeps, "config" | "buffer" | "lcmEngine" | "queueBufferedExtraction"> &
    Partial<Pick<TurnIngestionDeps, "getStorage" | "passiveCorrectionDedup">>,
  bySession: Map<string, BufferTurn[]>,
  options: {
    archiveLcm?: boolean;
    writeNamespaceOverride?: string;
    principalOverride?: string;
    scopeProfileWritePlan?: ResolvedScopeProfilePlan | null;
    codingContext?: CodingContext;
    bufferAdmissionIdempotencyKey?: string;
    /**
     * COS-825: per-turn transcript durability proven by the observe surface's
     * persister, aligned with the request's turn order. An oversized turn
     * skips admission only when its own entry is `true`; absent or `false`
     * flags admit the turn — a skip without a durable copy loses content.
     */
    transcriptDurableByTurn?: readonly boolean[];
  },
): Promise<void> {
  const resolvedWriteTarget =
    options.writeNamespaceOverride ??
    (resolveNamespaceCapabilities(deps.config).namespaces === true
      ? options.scopeProfileWritePlan?.writeNamespace
      : deps.config.defaultNamespace);
  if (!resolvedWriteTarget) {
    throw new StorageTargetRequiredError(
      "accepted capture requires an explicit storage target (writeNamespaceOverride or scopeProfileWritePlan.writeNamespace)",
    );
  }
  const pin = (turn: BufferTurn): BufferTurn => {
    const pinned: BufferTurn = { ...turn, acceptedCapture: true, writeNamespaceOverride: resolvedWriteTarget };
    if (options.codingContext) pinned.codingContext = options.codingContext;
    if (options.principalOverride) pinned.principalOverride = options.principalOverride;
    if (options.scopeProfileWritePlan) pinned.scopeProfileWritePlan = options.scopeProfileWritePlan;
    return pinned;
  };
  const admissionKey = options.bufferAdmissionIdempotencyKey?.trim();
  const pinnedBatches = [...bySession].map(([bufferKey, sessionTurns]) => ({ bufferKey, turns: sessionTurns.map(pin) }));
  // COS-825: oversized observe turns stay in the transcript store but skip
  // LLM extraction admission (deterministic sampling may keep a share). The
  // gate below requires the per-turn transcript durability the observe
  // surface proves, so a turn with no durable copy is never skipped.
  const batches: { bufferKey: string; turns: BufferTurn[] }[] = [];
  const oversizeSkipped: SkippedOversizeTurn[] = [];
  let oversizeTotal = 0;
  for (const { bufferKey, turns } of pinnedBatches) {
    oversizeTotal += turns.length;
    const kept: BufferTurn[] = [];
    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index];
      // COS-825 (review): skip requires THIS turn's durable transcript copy —
      // the per-turn result from the observe surface's persister, not a
      // config capability. Without the proof the turn is admitted as before,
      // because skipping would strand content the replay log cannot recover.
      const durablyWritten = options.transcriptDurableByTurn?.[index] === true;
      if (durablyWritten && isOversizeTurnSkipped(deps.config, bufferKey, turn)) {
        const transcriptSessionKey = observeTranscriptSessionKey(bufferKey, resolvedWriteTarget, deps.config);
        const skippedTurn: SkippedOversizeTurn = {
          bufferKey,
          turn,
          index,
          writeNamespace: resolvedWriteTarget,
          transcriptSessionKey,
          contentFingerprint: observeTranscriptFingerprint(transcriptSessionKey, turn.role, turn.content),
        };
        if (options.principalOverride !== undefined) skippedTurn.principalOverride = options.principalOverride;
        // Replay must keep the trusted connector identity (review P1).
        if (turn.sourceConnector !== undefined) skippedTurn.sourceConnector = turn.sourceConnector;
        // Capture-time coding context + scope-profile identity: replay
        // re-resolves scope policy with the original binding and refuses a
        // revoked profile/layer (review).
        if (options.codingContext !== undefined) skippedTurn.codingContext = options.codingContext;
        const plan = options.scopeProfileWritePlan ?? undefined;
        if (plan) skippedTurn.scopeProfileIdentity = {
          profileId: plan.profileId,
          writeLayer: plan.writeLayer,
          writeNamespace: plan.writeNamespace,
        };
        oversizeSkipped.push(skippedTurn);
        continue;
      }
      kept.push(turn);
    }
    if (kept.length > 0) batches.push({ bufferKey, turns: kept });
  }
  let refusal: BoundedAdmissionRefusal | undefined;
  const onRefused = (reason: BoundedAdmissionRefusal): void => {
    refusal = reason;
  };
  // COS-825 (codex round 2): append the skip log BEFORE admission — admission
  // records its idempotency key, so a retry that short-circuits at
  // "duplicate" must already find the records on disk. An append failure
  // aborts the ingest before the key is recorded, so the client retry starts
  // clean; the writer's TTL dedupe keeps same-process retries from
  // double-logging.
  if (oversizeSkipped.length > 0) {
    await recordSkippedOversizeTurns(deps.config.memoryDir, deps.config, oversizeSkipped);
  }
  const outcomes = admissionKey
    ? await deps.buffer.addTurnsBoundedForObserveReplay(batches, admissionKey, onRefused)
    : await deps.buffer.addTurnsBounded(batches, onRefused);
  if (outcomes === "duplicate") return;
  if (outcomes === null) throw replayRefusal(refusal, batches);

  // COS-825 subset barrier: the sessions THIS observe admitted must be durable
  // before the ack, but other dirty sessions keep their #3389 steady-state
  // deferral (armed retry lands the tail) instead of being forced per observe.
  const forceKeys = new Set(outcomes.map(({ bufferKey }) => bufferKey));
  await deps.buffer.flushPendingSave({ throwOnFailure: true, allowDeferral: true, forceKeys });

  // Breakthrough #1: promote explicit live corrections immediately on /observe
  // admission (when correctionCaptureMode === "auto") without waiting for the
  // buffered extraction threshold.
  const getStorage = deps.getStorage;
  const dedup = deps.passiveCorrectionDedup;
  if (getStorage && dedup) {
    for (const [bufferKey, sessionTurns] of bySession) {
      await promoteInstantRulesForLiveTurns({
        turns: sessionTurns,
        config: deps.config,
        getStorage: (ns) => getStorage(ns),
        dedup,
        sessionKey: bufferKey,
        principal: options.principalOverride,
        namespace: resolvedWriteTarget,
        isLiveSession: !bufferKey.startsWith("replay:"),
        preAuthorizedTarget: true,
      });
    }
  }

  if (oversizeSkipped.length > 0) {
    log.info(
      `extraction oversize skip: ${oversizeSkipped.length}/${oversizeTotal} observe turns skipped from LLM extraction ` +
        `(>${deps.config.extractionOversizeMaxChars} chars, sampleRate=${deps.config.extractionOversizeSampleRate}); replay log ${path.join(deps.config.memoryDir, "state", "extraction-skipped")}`,
    );
  }

  if (options.archiveLcm !== false && deps.lcmEngine?.enabled) {
    for (const [bufferKey, sessionTurns] of bySession) {
      await deps.lcmEngine.observeMessages(
        bufferKey,
        sessionTurns.map((turn) => ({
          role: turn.role,
          content: turn.content,
          parts: turn.parts,
          rawContent: turn.rawContent,
          sourceFormat: turn.sourceFormat,
        })),
      );
    }
  }

  for (const { bufferKey, outcome } of outcomes) {
    if (outcome.decision !== "keep_buffering" && outcome.extractionTurns) {
      queueBufferedCaptureScopeGroups(deps.queueBufferedExtraction, outcome.extractionTurns, bufferKey, options);
    }
  }
}

function replayRefusal(
  refusal: BoundedAdmissionRefusal | undefined,
  batches: readonly { bufferKey: string; turns: readonly BufferTurn[] }[],
): ReplayAdmissionRefusedError {
  if (refusal?.reason === "session_turn_cap") {
    return new ReplayAdmissionRefusedError(
      `durable observe capture refused: session ${refusal.bufferKey} holds the per-session turn cap ` +
        `(${refusal.maxTurnsPerSession}) of unextracted turns; retry after extraction drains it`,
    );
  }
  if (refusal?.reason === "pending_size_cap") {
    return new ReplayAdmissionRefusedError(
      `durable observe capture refused: extraction buffer holds its size limit ` +
        `(${refusal.maxPendingChars} characters) of unextracted turns; retry after extraction drains it`,
    );
  }
  const refusedKey = batches.find((batch) => batch.turns.length > 0)?.bufferKey ?? "unknown";
  const cap = refusal?.reason === "session_entry_cap" ? ` (${refusal.maxSessionEntries})` : "";
  return new ReplayAdmissionRefusedError(
    `durable observe capture refused: extraction buffer at entry capacity, session-entry cap${cap} ` +
      `full for batch containing ${refusedKey}`,
  );
}
