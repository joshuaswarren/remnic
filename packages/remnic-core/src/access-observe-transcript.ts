/**
 * Observe-derived transcript persistence (issue #2783).
 *
 * Delegate-mode gateways POST every turn to `/observe`; without a transcript
 * append in the daemon's observe path the transcript store never grows and
 * the hourly summarizer starves silently while every run reports ok. This
 * module is that append: it mirrors the embedded runtime's `agent_end`
 * handler (src/index.ts) — same `TranscriptManager`, same entry shape, same
 * `transcriptEnabled` presentation gate, same 10-char noise floor.
 *
 * Turns are deduped against a bounded process-lifetime (session, role,
 * content) fingerprint — the daemon-side equivalent of the embedded
 * runtime's `observedInboundContentFingerprints`, extended to both roles
 * because an un-keyed client re-POST always carries the whole turn — so a
 * retry cannot double-write it.
 */

import { createHash, randomUUID } from "node:crypto";
import { lcmSessionKeyForNamespace } from "./coding/coding-namespace.js";
import { log } from "./logger.js";
import { resolvePresentationCapabilities } from "./capabilities.js";
import type { Orchestrator } from "./orchestrator.js";
import type { PluginConfig } from "./types.js";
import type { TranscriptEntry } from "./types.js";

const OBSERVE_TRANSCRIPT_DEDUPE_MAX_ENTRIES = 8192;
const OBSERVE_TRANSCRIPT_MIN_CONTENT_CHARS = 10;
/**
 * A fingerprint only suppresses re-POSTs inside this window. A client retry
 * lands seconds later; a session LEGITIMATELY repeating the same >10-char
 * turn usually does so minutes or hours later, and that repeat is a real
 * conversation event the transcripts must keep (review: preserve legitimate
 * repeated turns).
 */
const OBSERVE_TRANSCRIPT_DEDUPE_TTL_MS = 10 * 60 * 1000;

/**
 * The transcript-side session identity for an observe payload (issue #2783
 * review: namespace scoping). Two authenticated principals can submit the
 * same client-controlled sessionKey while resolving to different effective
 * write namespaces; persisting through the raw key would let one
 * principal's transcript-derived summaries surface under the other's
 * session. Mirror the LCM archive's answer (rule 42 parity): prefix the
 * key with the effective write namespace whenever it diverges from the
 * default store. The summarizer lists sessions from the store itself, so
 * reads self-consistently follow the same prefixed keys.
 */
export function observeTranscriptSessionKey(
  sessionKey: string,
  writeNamespace: string,
  config: Pick<PluginConfig, "defaultNamespace">
): string {
  return lcmSessionKeyForNamespace(writeNamespace, sessionKey, config.defaultNamespace) ?? sessionKey;
}

/**
 * The transcript-side dedupe identity for one observe turn — the same digest
 * ObserveTranscriptPersister records in its bounded FIFO. Exported so the
 * COS-825 extraction-skip replay log carries the SAME identity: transcript
 * entries are stamped with the persister's own append time (never the
 * capture timestamp) under the namespace-scoped session key, so a replay
 * runner matches turns by this fingerprint, not by timestamp.
 */
export function observeTranscriptFingerprint(sessionKey: string, role: string, content: string): string {
  return createHash("sha256").update(`${sessionKey}\0${role}\0${content}`).digest("hex");
}

/** Per-message transcript persistence results (see ObserveTranscriptPersister.persist). */
export interface ObserveTranscriptPersistResult {
  /** This call performed the append for the message. */
  appended: boolean[];
  /** The message's copy is durably in the store (append, or in-window duplicate). */
  durable: boolean[];
}

/**
 * The observe surface's step 5b: persist the payload to the per-session
 * transcript store when transcript presentation is enabled, undefined
 * otherwise. Best-effort by contract — a failing append logs inside the
 * persister and must not fail the observe (issue #2783).
 */
export async function persistObserveTranscripts(
  persister: ObserveTranscriptPersister,
  orchestrator: Orchestrator,
  sessionKey: string,
  writeNamespace: string,
  messages: ReadonlyArray<{ role: string; content: string }>,
): Promise<ObserveTranscriptPersistResult | undefined> {
  if (resolvePresentationCapabilities(orchestrator.config).transcript !== true) return undefined;
  return persister.persist(
    orchestrator,
    observeTranscriptSessionKey(sessionKey, writeNamespace, orchestrator.config),
    messages,
    sessionKey,
  );
}

/** Bounded FIFO of seen fingerprints; insertion order is the eviction order. */
export class ObserveTranscriptPersister {
  private readonly seenFingerprintsAt = new Map<string, number>();
  /** In-flight appends by fingerprint: an overlapping identical observe waits for the first append instead of double-writing. */
  private readonly inflightAppends = new Map<string, Promise<void>>();

  /**
   * Append every eligible message of an observe payload to the per-session
   * transcript store. Best-effort: a failing append logs and does not fail
   * the observe. Returns per-message results in input order:
   * `appended[i]` — THIS call performed the append for message i (the
   * response's `transcriptPersisted` aggregates this, preserving the #2783
   * contract that an overlapping duplicate which appended nothing reports
   * false); `durable[i]` — message i's copy is durably in the store, either
   * from this append or from an in-window duplicate whose earlier append
   * succeeded. The COS-825 oversize skip gate consumes `durable`: an
   * aggregate boolean cannot tell a durable turn from a failed append in
   * the same batch (review).
   */
  async persist(
    orchestrator: Orchestrator,
    sessionKey: string,
    messages: ReadonlyArray<{ role: string; content: string }>,
    rawSessionKey?: string
  ): Promise<ObserveTranscriptPersistResult> {
    const appended = new Array<boolean>(messages.length).fill(false);
    const durable = new Array<boolean>(messages.length).fill(false);
    // TranscriptManager.append silently no-ops for skip-listed channel types
    // (cron by default) — check BEFORE appending so the response's
    // transcriptPersisted stays truthful (review: report skipped appends).
    // TWO identities must be checked: the RAW session key (legacy channel
    // classification) and the namespace-scoped key the append itself uses —
    // a prefixed key can classify as a skip-listed channel even when the
    // raw key does not, and treating that no-op as a write would declare a
    // durability that never happened (review P1).
    const rawChannelType = orchestrator.transcript.getTranscriptPath(rawSessionKey ?? sessionKey).channelType;
    const effectiveChannelType = orchestrator.transcript.getTranscriptPath(sessionKey).channelType;
    if (
      orchestrator.config.transcriptSkipChannelTypes.includes(rawChannelType) ||
      orchestrator.config.transcriptSkipChannelTypes.includes(effectiveChannelType)
    ) {
      return { appended, durable };
    }
    for (const [messageIndex, message] of messages.entries()) {
      if (message.content.length < OBSERVE_TRANSCRIPT_MIN_CONTENT_CHARS) continue;
      // Fixed-size digest, never the raw content: 8192 retained entries of
      // full turn text is an avoidable heap-exhaustion surface on a daemon
      // that accepts arbitrary observe payloads (review round 2).
      const fingerprint = observeTranscriptFingerprint(sessionKey, message.role, message.content);
      // Two identical observes can overlap before either records its
      // fingerprint; both would then append and the transcript would carry
      // the turn twice. The attempt loop serializes per fingerprint: a caller
      // that finds an in-flight append awaits it and RE-RUNS BOTH checks — on
      // success the completed-set check skips the message; on failure (no
      // fingerprint recorded) exactly ONE waiter proceeds to retry, because
      // the check-then-register sequence has no await between its steps and
      // is therefore atomic on the event loop (review r4).
      for (let attempt = 0; attempt < 2; attempt++) {
        const seenAt = this.seenFingerprintsAt.get(fingerprint);
        if (seenAt !== undefined && Date.now() - seenAt < OBSERVE_TRANSCRIPT_DEDUPE_TTL_MS) {
          // Duplicate within the retry window: the earlier append succeeded
          // (fingerprints are remembered only on success), so the copy is
          // already durable in the store — but THIS call appended nothing.
          durable[messageIndex] = true;
          break; // duplicate within the retry window — skip the message
        }
        const inflight = this.inflightAppends.get(fingerprint);
        if (inflight) {
          await inflight;
          continue; // re-run both checks with the append's outcome visible
        }
        const entry: TranscriptEntry = {
          timestamp: new Date().toISOString(),
          role: message.role as TranscriptEntry["role"],
          content: message.content,
          sessionKey,
          turnId: randomUUID(),
        };
        const appendPromise = orchestrator.transcript
          .append(entry)
          .then(() => {
            // Remember only after a successful append: a transient failure
            // must not permanently swallow the turn — the client's retry has
            // to be able to re-append it (review round 2).
            this.remember(fingerprint);
            appended[messageIndex] = true;
            durable[messageIndex] = true;
          })
          .catch((err) => {
            // Same policy as the LCM enqueue in the observe path: transcript
            // persistence must never fail the observe itself.
            log.error(`access-observe transcript append failed: ${err}`);
          })
          .finally(() => {
            this.inflightAppends.delete(fingerprint);
          });
        this.inflightAppends.set(fingerprint, appendPromise);
        await appendPromise;
        break;
      }
    }
    return { appended, durable };
  }

  private remember(fingerprint: string): void {
    // Map.set keeps an existing key at its ORIGINAL insertion position, so a
    // TTL-refreshed fingerprint could still be the FIFO-oldest and get
    // evicted immediately — delete first to move it to the end (review r4).
    this.seenFingerprintsAt.delete(fingerprint);
    this.seenFingerprintsAt.set(fingerprint, Date.now());
    if (this.seenFingerprintsAt.size > OBSERVE_TRANSCRIPT_DEDUPE_MAX_ENTRIES) {
      const oldest = this.seenFingerprintsAt.keys().next().value;
      if (typeof oldest === "string") this.seenFingerprintsAt.delete(oldest);
    }
  }
}
