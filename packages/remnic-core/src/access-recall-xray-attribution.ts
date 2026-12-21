/**
 * IO flow for the opt-in counterfactual attribution diagnostic (issue
 * #15827). The pure leave-one-out accounting lives in
 * `recall-xray-attribution.ts`; this file owns the access-side plumbing:
 * fail-fast request validation, namespace/storage resolution, best-effort
 * memory reads, cancellation, and decorating the X-ray snapshot.
 *
 * Runs strictly post-capture so the recall hot path pays nothing.
 */

import { EngramAccessInputError } from "./access-errors.js";
import { throwIfAborted } from "./abort-error.js";
import {
  computeCounterfactualAttribution,
} from "./recall-xray-attribution.js";
import type { RecallXraySnapshot } from "./recall-xray.js";
import { SecureStoreLockedError } from "./secure-store/index.js";
import type { MemoryFile } from "./types.js";

/** The storage surface the diagnostic needs — nothing more. */
interface AttributionStorageReader {
  readMemoryByPath(path: string): Promise<MemoryFile | null>;
}

/** Fail-fast request validation, before recall executes. */
export function assertRecallXrayAttributionRequest(request: {
  attribution?: string;
  attributionAnswer?: string;
}): void {
  if (
    request.attribution !== undefined &&
    request.attribution !== "counterfactual-logprob"
  ) {
    throw new EngramAccessInputError(
      `recallXray: attribution must be "counterfactual-logprob" (got: ${String(request.attribution)})`,
    );
  }
  if (request.attribution === undefined && request.attributionAnswer !== undefined) {
    throw new EngramAccessInputError(
      "recallXray: attributionAnswer requires attribution to be set",
    );
  }
}

/**
 * Decorate `snapshot` in place: resolve each result's memory text
 * best-effort (unreadable memories drop out of the counterfactual set and
 * `scored` reports how many entered it), run the leave-one-out passes, and
 * attach per-result `{ scoreDrop, share }` plus the snapshot-level run
 * summary. Rows recall rejected (for example trust-score quarantines)
 * never entered the context, so they are excluded from scoring while
 * staying in the snapshot. `latencyMs` is the diagnostic wall time —
 * storage resolution, reads, scoring, and assembly.
 */
export async function applyCounterfactualAttribution(options: {
  snapshot: RecallXraySnapshot;
  query: string;
  request: { abortSignal?: AbortSignal; attributionAnswer?: string };
  resolveNamespace: (namespace: string) => string;
  defaultNamespace: string;
  getStorage: (namespace: string) => Promise<AttributionStorageReader>;
}): Promise<void> {
  const { snapshot, query, request } = options;
  const startedAt = Date.now();
  throwIfAborted(request.abortSignal, "recall X-ray aborted before counterfactual attribution");
  const namespace = snapshot.namespace
    ? options.resolveNamespace(snapshot.namespace)
    : options.defaultNamespace;
  const storage = await options.getStorage(namespace);
  throwIfAborted(request.abortSignal, "recall X-ray aborted before counterfactual attribution reads");
  const memoryByIndex = await Promise.all(
    snapshot.results.map(async (result) => {
      try {
        return await storage.readMemoryByPath(result.path);
      } catch (err) {
        // Locked is not unreadable: callers distinguish a locked store from
        // a missing memory, matching the reads at lines 374/406/427.
        if (err instanceof SecureStoreLockedError) throw err;
        return null;
      }
    }),
  );
  throwIfAborted(request.abortSignal, "recall X-ray aborted after counterfactual attribution reads");
  const scoredIndices: number[] = [];
  const chunks: { id: string; text: string }[] = [];
  for (const [index, memory] of memoryByIndex.entries()) {
    const text = memory?.content;
    if (text && snapshot.results[index]!.rejectedBy === undefined) {
      scoredIndices.push(index);
      chunks.push({ id: snapshot.results[index]!.memoryId || snapshot.results[index]!.path, text });
    }
  }
  const attributionInput: Parameters<typeof computeCounterfactualAttribution>[1] = { query };
  if (request.attributionAnswer !== undefined) {
    attributionInput.answer = request.attributionAnswer;
  }
  const outcome = await computeCounterfactualAttribution(chunks, attributionInput);
  throwIfAborted(request.abortSignal, "recall X-ray aborted after counterfactual attribution scoring");
  if (chunks.length > 0) {
    snapshot.results = snapshot.results.map((result, index) => {
      const position = scoredIndices.indexOf(index);
      if (position === -1) return result;
      const chunkAttribution = outcome.chunks[position]!;
      return {
        ...result,
        counterfactualAttribution: {
          scoreDrop: chunkAttribution.drop,
          share: chunkAttribution.share,
        },
      };
    });
  }
  snapshot.counterfactualAttribution = {
    mode: "leave-one-out",
    scorer: "lexical-logprob-proxy",
    target: request.attributionAnswer !== undefined ? "answer" : "query",
    baseline: outcome.baseline,
    scored: chunks.length,
    latencyMs: Date.now() - startedAt,
  };
}
