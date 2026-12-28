/**
 * The extraction dead letter.
 *
 * A terminal failure class - one the provider cannot fix by answering
 * differently - must not be retried forever. The buffer drain force-flushes
 * every session on each pass and the observe path forces too, so an unbounded
 * retry re-observes the same turns forever and walks the daemon into its
 * memory cap. Once a fingerprint has used up its attempt budget it is dead:
 * it is never attempted again, not even by a forced flush.
 *
 * The dead letter stops the retry, it does not drop the window: the turns
 * stay buffered, and no processed fingerprint is recorded, so the no-drop and
 * never-mark-processed invariants both hold.
 *
 * This lives in its own module so extraction-run.ts stays under its file-size
 * ceiling.
 */

import { extractionFailureDeadLetters } from "./extraction-run-helpers.js";
import type { ExtractionFailureClass, MetaState } from "../types.js";
import { log } from "../logger.js";

/** One fingerprint's recorded retry state, as the run layer keeps it. */
export interface DeadLetterRetryStateEntry {
  attempts: number;
  nextEligibleAtMs: number;
  firstFailedAtMs: number;
  lastFailureClass: ExtractionFailureClass;
}

export interface DeadLetterCheckArgs {
  /** The fingerprint under extraction, if this run has one. */
  fingerprint: string | undefined;
  /** The namespace whose retry state to read. */
  namespace: string;
  /** The in-memory retry-state mirror, keyed by namespace then fingerprint. */
  retryState: Map<string, Map<string, DeadLetterRetryStateEntry>>;
  /** Hydrate the mirror from persisted meta before reading it. */
  hydrate: () => Promise<void>;
  /** The retry-state mirror, as hydrated by `hydrate` (kept so a
   *  foreground coordinator sees a dead letter a claim drain just wrote). */
  hydratedMirror?: Map<string, Map<string, DeadLetterRetryStateEntry>>;
  /** The attempt budget: the fingerprint is attempted at most this many times. */
  maxAttempts: number;
  /** Load the namespace's persisted meta (fresh read for the dead letter). */
  loadMeta: () => Promise<MetaState | null>;
  /** Whether the error is a deadline/abort error, which must propagate. */
  isDeadlineError: (error: Error) => boolean;
  /** Called before a deadline/abort error is rethrown, to release held resources. */
  onThrow?: () => void;
}

export interface DeadLetterVerdict {
  /** True when the fingerprint is dead and must not be attempted again. */
  deadLettered: boolean;
  attempts?: number;
  lastFailureClass?: ExtractionFailureClass;
}

/**
 * A bounded metadata read for the dead-letter check.
 *
 * The read must NOT be raced against the run's own deadline: the run's budget
 * belongs to the extraction itself, and a metadata read that consumed it would
 * make the post-persist save fail with a deadline error it did not cause. This
 * gives the read its own slice instead, so a slow read can only fail the
 * check, never the run.
 */
export async function readMetaBounded(
  loadMeta: () => Promise<MetaState | null>,
  boundMs = 100,
): Promise<MetaState | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      loadMeta(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("dead-letter metadata read exceeded its own bound")), boundMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Decide whether the fingerprint is dead-lettered. Fail-open: if the check
 * itself cannot run, the caller proceeds with the extraction - a broken check
 * must never block extraction.
 */
export async function checkExtractionDeadLetter(args: DeadLetterCheckArgs): Promise<DeadLetterVerdict> {
  if (!args.fingerprint) return { deadLettered: false };
  try {
    // Consult the mirror FIRST: if it already holds a terminal entry, a
    // hydration failure must not bypass the dead letter (forced runs would
    // re-call the extractor on every metadata outage).
    const pre = args.retryState.get(args.namespace)?.get(args.fingerprint);
    if (pre && extractionFailureDeadLetters(pre.lastFailureClass, pre.attempts, args.maxAttempts)) {
      log.warn("runExtraction: fingerprint dead-lettered after repeated terminal extraction failures; skipping", {
        attempts: pre.attempts, lastFailureClass: pre.lastFailureClass,
      });
      return { deadLettered: true, attempts: pre.attempts, lastFailureClass: pre.lastFailureClass };
    }
    await args.hydrate();
    const mirror = args.hydratedMirror ?? args.retryState;
    const entry = mirror.get(args.namespace)?.get(args.fingerprint);
    if (entry) {
      if (extractionFailureDeadLetters(entry.lastFailureClass, entry.attempts, args.maxAttempts)) {
        log.warn("runExtraction: fingerprint dead-lettered after repeated terminal extraction failures; skipping", {
          attempts: entry.attempts,
          lastFailureClass: entry.lastFailureClass,
        });
        return { deadLettered: true, attempts: entry.attempts, lastFailureClass: entry.lastFailureClass };
      }
    }
    // A claim drain writes its dead letter straight to meta.json, so the mirror
    // of a foreground coordinator may not hold it. A below-cap mirror entry is
    // not proof that the fingerprint is alive: an isolated claim drain may have
    // dead-lettered it since. Consult the fresh persisted state when the mirror
    // has no entry for the fingerprint, or when the mirror entry is a
    // local_llm_parse_rejected below its cap - that class is the one a drain can
    // dead-letter behind the foreground coordinator's back. Other classes keep
    // the mirror as the authority for their attempt count and nextEligibleAt
    // backoff, so the ordinary paths read no extra state.
    const mirrorHasFingerprint = Boolean(args.hydratedMirror?.get(args.namespace)?.has(args.fingerprint));
    const needsPersistedCheck =
      !mirrorHasFingerprint || entry?.lastFailureClass === "local_llm_parse_rejected";
    if (needsPersistedCheck) {
      let persisted: MetaState | null;
      try {
        persisted = await args.loadMeta();
      } catch (err) {
        if (err instanceof Error && args.isDeadlineError(err)) {
          args.onThrow?.();
          throw err;
        }
        log.warn("runExtraction: dead-letter persisted-state read failed; proceeding (fail-open)", err);
        return { deadLettered: false };
      }
      // SAFETY: loadMeta returns the storage's validated MetaState; its parser
      // already narrowed the retry-state entries (class/attempts/dates).
      const persistedEntries = (persisted as MetaState | null)?.extractionRetryState ?? [];
      const persistedEntry = persistedEntries.find((e) => e.fingerprint === args.fingerprint);
      if (persistedEntry && extractionFailureDeadLetters(persistedEntry.lastFailureClass, persistedEntry.attempts, args.maxAttempts)) {
        log.warn("runExtraction: fingerprint dead-lettered per persisted state; skipping", {
          attempts: persistedEntry.attempts, lastFailureClass: persistedEntry.lastFailureClass,
        });
        return { deadLettered: true, attempts: persistedEntry.attempts, lastFailureClass: persistedEntry.lastFailureClass };
      }
    }
    return { deadLettered: false };
  } catch (err) {
    // A deadline or abort must propagate: the caller asked for a bound, and an
    // ordinary metadata failure is the only thing that may continue.
    if (err instanceof Error && args.isDeadlineError(err)) {
      args.onThrow?.();
      throw err;
    }
    log.warn("runExtraction: dead-letter check failed; proceeding (fail-open)", err);
    return { deadLettered: false };
  }
}
