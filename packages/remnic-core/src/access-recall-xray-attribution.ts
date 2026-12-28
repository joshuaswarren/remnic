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
  type ContradictionJudgeClient,
  createVerdictCache,
  judgeContradictionPairs,
} from "./contradiction/contradiction-judge.js";
import {
  computeCounterfactualAttribution,
} from "./recall-xray-attribution.js";
import { type AnswerVerdicts, judgeAnswerSources, type VerdictMemory, type VerdictModel } from "./recall-xray-verdict.js";
import type { RecallXrayResult, RecallXraySnapshot } from "./recall-xray.js";
import { SecureStoreLockedError } from "./secure-store/index.js";
import { effectiveValidAt } from "./temporal-validity.js";
import type { MemoryFile, PluginConfig } from "./types.js";

/**
 * `counterfactual-logprob` scores lexical support only and calls no model.
 * `counterfactual-answer` also asks the model again without each suspect memory
 * and reports a verdict (see `recall-xray-verdict.ts`).
 */
export type RecallXrayAttributionMode = "counterfactual-logprob" | "counterfactual-answer";

const ANSWER_TIMEOUT_MS = 15_000;
const ANSWER_MAX_TOKENS = 48;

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
    request.attribution !== "counterfactual-logprob" &&
    request.attribution !== "counterfactual-answer"
  ) {
    throw new EngramAccessInputError(
      `recallXray: attribution must be "counterfactual-logprob" or "counterfactual-answer" (got: ${String(request.attribution)})`,
    );
  }
  if (request.attribution === undefined && request.attributionAnswer !== undefined) {
    throw new EngramAccessInputError(
      "recallXray: attributionAnswer requires attribution to be set",
    );
  }
}

/** The fast local model and the contradiction judge, as `counterfactual-answer` needs them. */
export function recallVerdictModel(
  llm: ContradictionJudgeClient,
  config: PluginConfig,
): VerdictModel {
  const cache = createVerdictCache();
  return {
    async ask(system, user) {
      const reply = await llm.chatCompletion(
        [{ role: "system", content: system }, { role: "user", content: user }],
        { maxTokens: ANSWER_MAX_TOKENS, temperature: 0, timeoutMs: ANSWER_TIMEOUT_MS, operation: "xray-counterfactual" },
      );
      return reply?.content ?? null;
    },
    async contradicts(a, b) {
      const { results } = await judgeContradictionPairs(
        [{ memoryIdA: a.id, memoryIdB: b.id, textA: a.text, textB: b.text }],
        config,
        llm,
        null,
        cache,
      );
      return [...results.values()].some((result) => result.verdict === "contradicts");
    },
  };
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
  request: { abortSignal?: AbortSignal; attribution?: RecallXrayAttributionMode; attributionAnswer?: string };
  resolveNamespace: (namespace: string) => string;
  defaultNamespace: string;
  getStorage: (namespace: string) => Promise<AttributionStorageReader>;
  /** Required by `counterfactual-answer`; the other mode calls no model. */
  model?: VerdictModel;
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
  const chunks: VerdictMemory[] = [];
  for (const [index, memory] of memoryByIndex.entries()) {
    const text = memory?.content;
    if (text && snapshot.results[index]!.rejectedBy === undefined) {
      scoredIndices.push(index);
      const chunk: VerdictMemory = { id: snapshot.results[index]!.memoryId || snapshot.results[index]!.path, text };
      if (request.attribution === "counterfactual-answer") chunk.assertedAt = effectiveValidAt(memory.frontmatter);
      chunks.push(chunk);
    }
  }
  const attributionInput: Parameters<typeof computeCounterfactualAttribution>[1] = { query };
  if (request.attributionAnswer !== undefined) {
    attributionInput.answer = request.attributionAnswer;
  }
  let judged: AnswerVerdicts | undefined;
  if (request.attribution === "counterfactual-answer") {
    if (!options.model) throw new Error("counterfactual-answer attribution needs a model");
    judged = await judgeAnswerSources({
      ...attributionInput,
      memories: chunks,
      model: options.model,
      abortSignal: request.abortSignal,
    });
    attributionInput.answer ??= judged.answer ?? undefined;
  }
  const outcome = await computeCounterfactualAttribution(chunks, attributionInput);
  throwIfAborted(request.abortSignal, "recall X-ray aborted after counterfactual attribution scoring");
  if (chunks.length > 0) {
    snapshot.results = snapshot.results.map((result, index) => {
      const position = scoredIndices.indexOf(index);
      if (position === -1) return result;
      const chunkAttribution = outcome.chunks[position]!;
      const counterfactualAttribution: RecallXrayResult["counterfactualAttribution"] = {
        scoreDrop: chunkAttribution.drop,
        share: chunkAttribution.share,
      };
      const verdict = judged?.verdicts.get(position);
      if (verdict) counterfactualAttribution.verdict = verdict;
      return { ...result, counterfactualAttribution };
    });
  }
  snapshot.counterfactualAttribution = {
    mode: "leave-one-out",
    scorer: "lexical-logprob-proxy",
    target: attributionInput.answer !== undefined ? "answer" : "query",
    baseline: outcome.baseline,
    scored: chunks.length,
    latencyMs: Date.now() - startedAt,
  };
  if (judged) {
    const { answer, status, modelCalls } = judged;
    snapshot.counterfactualAttribution.answerCheck = { answer, status, modelCalls };
  }
}
