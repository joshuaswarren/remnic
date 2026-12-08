import { isPreemptedExtraction } from "./abort-error.js";
import { log } from "./logger.js";

type PendingObservePreparation = {
  cancelled: boolean;
  scopeHint?: string;
  principal?: string;
  namespace?: string;
  scopeResolved: boolean;
  resolvedScopeFences: Array<{ principal?: string; namespace?: string }>;
  released: Promise<void>;
  release: () => void;
};

function resolvedScopesMatch(
  left: { principal?: string; namespace?: string },
  right: { principal?: string; namespace?: string },
): boolean {
  return left.principal === right.principal && left.namespace === right.namespace;
}

function preparationMatchesScope(
  reservation: PendingObservePreparation,
  principal: string | undefined,
  namespace: string | undefined,
  scopeHint: string | undefined,
): boolean {
  if (reservation.scopeResolved) {
    return resolvedScopesMatch(reservation, { principal, namespace });
  }
  return reservation.scopeHint === undefined || scopeHint === undefined || reservation.scopeHint === scopeHint;
}

export type PendingObservePreparationHandle = {
  isCancelled(): boolean;
  setScope(principal?: string, namespace?: string): void;
  release(): void;
};

export function pendingObserveScopeHint(options: {
  namespace?: string;
  projectTag?: string;
  cwd?: string;
}): string | undefined {
  const namespace = options.namespace?.trim();
  if (namespace) return `namespace:${namespace}`;
  const projectTag = options.projectTag?.trim();
  if (projectTag) return `projectTag:${projectTag}`;
  const cwd = options.cwd?.trim();
  return cwd ? `cwd:${cwd}` : undefined;
}

type PendingObserveExtraction = {
  promise: Promise<void>;
  running: Promise<void>;
};

export class PendingObserveExtractionTracker {
  private readonly entries = new Map<string, PendingObserveExtraction>();
  private readonly preparations = new Map<string, Set<PendingObservePreparation>>();

  reserve(sessionKey: string, scopeHint?: string): PendingObservePreparationHandle {
    let released = false;
    let resolveReleased: () => void = () => {};
    const reservation: PendingObservePreparation = {
      cancelled: false,
      scopeResolved: false,
      resolvedScopeFences: [],
      scopeHint,
      released: new Promise<void>((resolve) => {
        resolveReleased = resolve;
      }),
      release: () => {
        if (released) return;
        released = true;
        const entries = this.preparations.get(sessionKey);
        entries?.delete(reservation);
        if (entries?.size === 0) this.preparations.delete(sessionKey);
        resolveReleased();
      },
    };
    const entries = this.preparations.get(sessionKey) ?? new Set<PendingObservePreparation>();
    entries.add(reservation);
    this.preparations.set(sessionKey, entries);
    return {
      isCancelled: () => reservation.cancelled,
      setScope: (principal, namespace) => {
        reservation.principal = principal;
        reservation.namespace = namespace;
        reservation.scopeResolved = true;
        if (reservation.resolvedScopeFences.some((fence) => resolvedScopesMatch(reservation, fence))) {
          reservation.cancelled = true;
        }
      },
      release: reservation.release,
    };
  }

  private async waitForPreparations(
    sessionKey: string,
    principal: string | undefined,
    namespace: string | undefined,
    scopeHint: string | undefined,
  ): Promise<void> {
    while (true) {
      const reservations = [...(this.preparations.get(sessionKey) ?? [])];
      for (const reservation of reservations) {
        if (
          !reservation.cancelled &&
          !reservation.scopeResolved &&
          !preparationMatchesScope(reservation, principal, namespace, scopeHint) &&
          !reservation.resolvedScopeFences.some((fence) =>
            resolvedScopesMatch(fence, { principal, namespace }),
          )
        ) {
          reservation.resolvedScopeFences.push({ principal, namespace });
        }
      }
      const pending = reservations.filter(
        (reservation) =>
          !reservation.cancelled && preparationMatchesScope(reservation, principal, namespace, scopeHint),
      );
      if (pending.length === 0) return;
      await Promise.all(pending.map((reservation) => reservation.released));
    }
  }


  key(sessionKey: string, principal: string | undefined, namespace: string | undefined): string {
    return `${sessionKey}\u0000${principal ?? ""}\u0000${namespace ?? ""}`;
  }

  track(key: string, extraction: Promise<void>): void {
    const previous = this.entries.get(key);
    const promise = previous
      ? Promise.allSettled([previous.promise, extraction]).then((results) => {
          const rejected = results.find(
            (result): result is PromiseRejectedResult =>
              result.status === "rejected" &&
              !(result.reason instanceof Error && isPreemptedExtraction(result.reason)),
          );
          if (rejected) throw rejected.reason;
        })
      : extraction;
    const entry = { promise, running: previous?.running ?? extraction };
    this.entries.set(key, entry);
    // Any settle (success OR rejection — preemption is just one rejection
    // kind) ends the pending entry; leaving a settled failure tracked wedged
    // the key and chained later observes onto a dead promise.
    void promise
      .then(() => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      })
      .catch((err) => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
        // A force-flush preemption is the EXPECTED outcome (the extraction
        // queue logs it once at debug), never an error here (#3797).
        if (err instanceof Error && isPreemptedExtraction(err)) return;
        log.error(`access-observe background extraction failed: ${err}`);
      });
  }

  async wait(
    sessionKey: string,
    principal: string | undefined,
    namespace: string | undefined,
    abortSignal?: AbortSignal,
    registerCancellation?: (cancel: () => void) => void,
    scopeHint?: string,
    preemptAfterAdmission?: () => void,
  ): Promise<void> {
    const key = this.key(sessionKey, principal, namespace);
    // COS-825: a dead force-flush caller (abort or deadline) stops only its
    // own WAIT. The tracked extractions were accepted by other observes and
    // keep running to completion — stopping must never cancel them.
    let stopped = abortSignal?.aborted === true;
    const { promise: stoppedPromise, resolve: stopWaiting } = Promise.withResolvers<void>();
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      stopWaiting();
    };
    let abortHandler: (() => void) | undefined;
    if (abortSignal) {
      abortHandler = () => stop();
      abortSignal.addEventListener("abort", abortHandler, { once: true });
    }
    registerCancellation?.(stop);
    // The outcome is TAGGED at the reaction site: a rejection must reach the
    // caller even when the tracker's own settle handler deletes the entry
    // first (a bare `Promise.race` loses that race to the deletion).
    type SettleOutcome =
      | { kind: "stopped" }
      | { kind: "settled" }
      | { kind: "rejected"; error: unknown };
    const raceSettle = async (work: Promise<void>): Promise<SettleOutcome> => {
      try {
        await Promise.race([work, stoppedPromise]);
      } catch (error) {
        return { kind: "rejected", error };
      }
      return stopped ? { kind: "stopped" } : { kind: "settled" };
    };
    try {
      await Promise.race([
        this.waitForPreparations(sessionKey, principal, namespace, scopeHint),
        stoppedPromise,
      ]);
      if (stopped) return;
      if (preemptAfterAdmission) {
        preemptAfterAdmission();
        const running = this.entries.get(key)?.running;
        if (!running) return;
        const outcome = await raceSettle(running);
        if (outcome.kind === "stopped") return;
        if (outcome.kind === "rejected") {
          if (this.entries.get(key)?.running === running) this.entries.delete(key);
          if (!(outcome.error instanceof Error && isPreemptedExtraction(outcome.error))) {
            throw outcome.error;
          }
        }
        return;
      }
      while (true) {
        const entry = this.entries.get(key);
        if (!entry) return;
        const outcome = await raceSettle(entry.promise);
        if (outcome.kind === "stopped") return;
        if (outcome.kind === "rejected") {
          if (!(outcome.error instanceof Error && isPreemptedExtraction(outcome.error))) {
            // A replaced entry means a newer generation owns the wait; a
            // REMOVED entry means this generation settled — its failure is
            // ours to surface.
            if (this.entries.get(key) === undefined) {
              this.entries.delete(key);
              throw outcome.error;
            }
            continue;
          }
          if (this.entries.get(key) === entry) this.entries.delete(key);
          return;
        }
        if (this.entries.get(key) !== entry) continue;
        this.entries.delete(key);
        return;
      }
    } finally {
      if (abortHandler && abortSignal) abortSignal.removeEventListener("abort", abortHandler);
    }
  }
}
