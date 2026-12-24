/**
 * Contradiction Judge — LLM-as-judge for semantic contradiction detection (issue #520).
 *
 * Pairs semantically-similar memories and classifies their relationship.
 * Reuses the extraction-judge adapter pattern but with a contradiction-specific
 * prompt and verdict taxonomy.
 *
 * Design constraints:
 *   - Default verdict on any failure is "needs-user" (rule 48: least-privileged default).
 *   - Never auto-resolve; all verdicts enter the review queue.
 *   - Content-hash caching avoids redundant LLM calls across runs.
 */

import { createHash } from "node:crypto";
import { log } from "../logger.js";
import type { PluginConfig } from "../types.js";
import type { LocalLlmClient } from "../local-llm.js";
import type { FallbackLlmClient } from "../fallback-llm.js";
import { extractJsonCandidates } from "../json-extract.js";

// ── Types ──────────────────────────────────────────────────────────────────────

export type ContradictionVerdict =
  | "contradicts"
  | "independent"
  | "duplicates"
  | "needs-user";

/** All the judge needs from a local model client. */
export type ContradictionJudgeClient = {
  chatCompletion(
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    options?: { maxTokens?: number; temperature?: number; timeoutMs?: number; operation?: string },
  ): Promise<{ content: string } | null>;
};

export interface ContradictionJudgeInput {
  /** Memory ID of the first fact. */
  memoryIdA: string;
  /** Memory ID of the second fact. */
  memoryIdB: string;
  /** Content text of the first fact. */
  textA: string;
  /** Content text of the second fact. */
  textB: string;
  /** Category of the first fact (optional context). */
  categoryA?: string;
  /** Category of the second fact (optional context). */
  categoryB?: string;
}

export interface ContradictionJudgeResult {
  /** Memory IDs of the pair. */
  memoryIdA: string;
  memoryIdB: string;
  /** Verdict from the judge. */
  verdict: ContradictionVerdict;
  /** Human-readable rationale. */
  rationale: string;
  /** Confidence in [0, 1]. */
  confidence: number;
}

export interface ContradictionJudgeBatchResult {
  /** Results keyed by pair key ("idA:idB"). */
  results: Map<string, ContradictionJudgeResult>;
  /** Number served from cache. */
  cached: number;
  /** Number produced by LLM call. */
  judged: number;
  /** Total wall-clock time in ms. */
  elapsed: number;
}

// ── Prompt ─────────────────────────────────────────────────────────────────────

const CONTRADICTION_JUDGE_PROMPT = `You are a memory contradiction classifier. You will receive pairs of stored memories and must classify their semantic relationship.

For each pair, respond with a JSON array where each element has:
- "pairKey": the pairKey provided in the input
- "verdict": one of "contradicts", "independent", "duplicates", "needs-user"
- "rationale": one sentence explaining why
- "confidence": number between 0 and 1

VERDICT DEFINITIONS:
- "contradicts": The two memories make claims that cannot both be true. One must be wrong or outdated.
- "duplicates": The two memories convey essentially the same information (near-paraphrase).
- "independent": The memories are topically similar but do not conflict or duplicate.
- "needs-user": Cannot determine with sufficient confidence; requires human review.

IMPORTANT:
- Be conservative. When in doubt, prefer "needs-user" over a wrong classification.
- Two memories about the same entity/topic are NOT necessarily contradictory.
- Temporal changes ("Joshua uses pnpm" vs "Joshua switched to npm") ARE contradictions.
- Different aspects of the same entity ("Joshua uses pnpm" vs "Joshua works on Remnic") are "independent".`;

// ── Call size ──────────────────────────────────────────────────────────────────

/** The reply budget of one judge call, in tokens. */
const JUDGE_MAX_TOKENS = 4096;
/**
 * Pairs one judge call carries. A verdict is about 250 characters when its
 * pair key holds two full memory ids, so 20 verdicts are about 5,000
 * characters, which `JUDGE_MAX_TOKENS` holds with room to spare. A reply that
 * runs out of tokens loses every verdict after the cut.
 */
const JUDGE_CALL_MAX_PAIRS = 20;
/**
 * Memory text one judge call carries, in characters. It keeps the prompt of a
 * call near 4,000 tokens, so a scan never puts one request of hundreds of
 * thousands of tokens on a model server that extraction and recall share.
 */
const JUDGE_CALL_MAX_CHARS = 16_000;
/**
 * Text of one memory the judge reads, in characters: half a call, so that
 * any pair fits in one. The judge reads the start of a longer memory. Sent
 * whole, one long memory would make the request the bound exists to prevent,
 * and a model that cannot take it would end the run's calls at that pair.
 */
const JUDGE_MEMORY_MAX_CHARS = JUDGE_CALL_MAX_CHARS / 2;
const CUT_MARK = " [cut here: the memory is longer]";

/** The text of one memory as the judge reads it. */
function judgeText(text: string): string {
  return text.length <= JUDGE_MEMORY_MAX_CHARS ? text : `${text.slice(0, JUDGE_MEMORY_MAX_CHARS)}${CUT_MARK}`;
}

/** Split the pairs into calls, in order, each within the two bounds above. */
function splitIntoJudgeCalls(pairs: readonly ContradictionJudgeInput[]): ContradictionJudgeInput[][] {
  const calls: ContradictionJudgeInput[][] = [];
  let current: ContradictionJudgeInput[] = [];
  let currentChars = 0;
  for (const pair of pairs) {
    const pairChars =
      Math.min(pair.textA.length, JUDGE_MEMORY_MAX_CHARS) + Math.min(pair.textB.length, JUDGE_MEMORY_MAX_CHARS);
    const full = current.length >= JUDGE_CALL_MAX_PAIRS || currentChars + pairChars > JUDGE_CALL_MAX_CHARS;
    if (full) {
      calls.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(pair);
    currentChars += pairChars;
  }
  if (current.length > 0) calls.push(current);
  return calls;
}

// ── Stand-in verdicts ──────────────────────────────────────────────────────────

/** The rationale of each verdict the judge writes for a pair no model classified. */
const STAND_IN_RATIONALE = {
  noReply: "LLM call failed; requires manual review",
  omitted: "LLM response omitted this pair",
  unparsed: "Failed to parse judge response",
} as const;
const STAND_IN_RATIONALES: ReadonlySet<string> = new Set(Object.values(STAND_IN_RATIONALE));

/**
 * Whether a verdict is the judge's stand-in for a pair no model classified:
 * the call got no reply, the reply left the pair out, or the reply did not
 * parse. A model may answer "needs-user" with no confidence itself. That is a
 * verdict, and it carries the model's rationale, not one of these.
 */
export function isJudgeStandIn(
  verdict: Pick<ContradictionJudgeResult, "verdict" | "confidence" | "rationale">,
): boolean {
  return verdict.verdict === "needs-user" && verdict.confidence === 0 && STAND_IN_RATIONALES.has(verdict.rationale);
}

// ── Cache ──────────────────────────────────────────────────────────────────────

/** Module-level fallback cache — only used when caller does not supply one. */
let defaultVerdictCache: Map<string, ContradictionJudgeResult> = new Map();
const CACHE_MAX = 10_000;

function pairKey(idA: string, idB: string): string {
  const sorted = [idA, idB].sort();
  return `${sorted[0]}:${sorted[1]}`;
}

/**
 * The inputs by pair key, so a verdict finds its input without walking the
 * batch. The first input under a key is kept, as a walk from the start finds.
 */
function inputsByPairKey(inputs: readonly ContradictionJudgeInput[]): Map<string, ContradictionJudgeInput> {
  const byKey = new Map<string, ContradictionJudgeInput>();
  for (const input of inputs) {
    const key = pairKey(input.memoryIdA, input.memoryIdB);
    if (!byKey.has(key)) byKey.set(key, input);
  }
  return byKey;
}

function contentHash(a: ContradictionJudgeInput): string {
  // Sort each side pair to be order-independent (matching pairKey behavior)
  const sides = [
    { text: a.textA.trim(), category: (a.categoryA ?? "").trim() },
    { text: a.textB.trim(), category: (a.categoryB ?? "").trim() },
  ].sort((left, right) => {
    const leftKey = JSON.stringify(left);
    const rightKey = JSON.stringify(right);
    return leftKey.localeCompare(rightKey);
  });
  const normalized = JSON.stringify(sides);
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export function createVerdictCache(): Map<string, ContradictionJudgeResult> {
  return new Map();
}

export function clearVerdictCache(): void {
  defaultVerdictCache.clear();
}

export function verdictCacheSize(): number {
  return defaultVerdictCache.size;
}

// ── Public API ──────────────────────────────────────────────────────────────────

/**
 * Judge a batch of memory pairs for contradiction.
 *
 * Uses content-hash caching to skip pairs already judged in a prior run.
 * The pairs left go to the model in calls of bounded size, one at a time.
 * On any LLM failure, all unresolved pairs default to "needs-user": the
 * pairs of the call that got no reply, and the pairs of every call after it,
 * which are not sent.
 */
export async function judgeContradictionPairs(
  pairs: ContradictionJudgeInput[],
  config: PluginConfig,
  localLlm: LocalLlmClient | ContradictionJudgeClient | null,
  fallbackLlm: FallbackLlmClient | null,
  cache?: Map<string, ContradictionJudgeResult>,
): Promise<ContradictionJudgeBatchResult> {
  const startTime = Date.now();
  const results = new Map<string, ContradictionJudgeResult>();
  const activeCache = cache ?? defaultVerdictCache;
  let cached = 0;
  let judged = 0;

  // Partition into cached vs needs-judging
  const toJudge: ContradictionJudgeInput[] = [];
  for (const pair of pairs) {
    const key = pairKey(pair.memoryIdA, pair.memoryIdB);
    const hash = contentHash(pair);
    const cachedResult = activeCache.get(hash);
    if (cachedResult) {
      results.set(key, { ...cachedResult, memoryIdA: pair.memoryIdA, memoryIdB: pair.memoryIdB });
      cached++;
    } else {
      toJudge.push(pair);
    }
  }

  if (toJudge.length === 0) {
    return { results, cached, judged, elapsed: Date.now() - startTime };
  }

  // Two inputs for one pair share one verdict, so only the first is sent;
  // split first, they could fall in different calls and be judged twice.
  const onePerPair = [...inputsByPairKey(toJudge).values()];

  // A call that gets no reply from either client ends the calls: a model
  // that is down would otherwise be asked once more for every call left.
  let modelAnswers = true;
  for (const call of splitIntoJudgeCalls(onePerPair)) {
    const llmResponse = modelAnswers ? await askJudge(call, config, localLlm, fallbackLlm) : null;

    // Parse response or default to needs-user
    if (llmResponse) {
      const candidates = extractJsonCandidates(llmResponse);
      const callByKey = inputsByPairKey(call);
      const parsed = parseJudgeResponse(candidates, call, callByKey);

      for (const result of parsed) {
        const key = pairKey(result.memoryIdA, result.memoryIdB);
        results.set(key, result);

        // Update cache. A stand-in for a pair no model classified is not
        // remembered: like a call with no reply, it is asked again, and a
        // cached one would hold the pair for the whole life of the cache.
        const input = callByKey.get(key);
        if (input && !isJudgeStandIn(result)) {
          const hash = contentHash(input);
          if (activeCache.size >= CACHE_MAX) {
            const firstKey = activeCache.keys().next().value;
            if (firstKey !== undefined) activeCache.delete(firstKey);
          }
          activeCache.set(hash, result);
        }
        judged++;
      }
    } else {
      modelAnswers = false;
      // All unresolved → needs-user (rule 48)
      for (const pair of call) {
        const key = pairKey(pair.memoryIdA, pair.memoryIdB);
        const result: ContradictionJudgeResult = {
          memoryIdA: pair.memoryIdA,
          memoryIdB: pair.memoryIdB,
          verdict: "needs-user",
          rationale: STAND_IN_RATIONALE.noReply,
          confidence: 0,
        };
        results.set(key, result);
        judged++;
      }
    }
  }

  return { results, cached, judged, elapsed: Date.now() - startTime };
}

// ── Internals ──────────────────────────────────────────────────────────────────

/** One judge call: the local model first, then the fallback. Null when neither replies. */
async function askJudge(
  call: readonly ContradictionJudgeInput[],
  config: PluginConfig,
  localLlm: LocalLlmClient | ContradictionJudgeClient | null,
  fallbackLlm: FallbackLlmClient | null,
): Promise<string | null> {
  const pairDescriptions = call.map((p, i) => {
    const pk = pairKey(p.memoryIdA, p.memoryIdB);
    const catA = p.categoryA ? ` [${p.categoryA}]` : "";
    const catB = p.categoryB ? ` [${p.categoryB}]` : "";
    return `Pair ${i + 1} (pairKey: "${pk}"):${catA} "${judgeText(p.textA)}"${catB} "${judgeText(p.textB)}"`;
  });

  const userMessage = `Classify these ${call.length} memory pair(s):\n\n${pairDescriptions.join("\n\n")}`;

  let llmResponse: string | null = null;

  if (localLlm) {
    try {
      llmResponse = await callLlm(localLlm, config, userMessage);
    } catch (err) {
      log.warn("[contradiction-judge] local LLM call failed: %s", err instanceof Error ? err.message : err);
    }
  }

  if (!llmResponse && fallbackLlm) {
    try {
      llmResponse = await callLlm(fallbackLlm, config, userMessage);
    } catch (err) {
      log.warn("[contradiction-judge] fallback LLM call failed: %s", err instanceof Error ? err.message : err);
    }
  }

  return llmResponse || null;
}

async function callLlm(
  client: LocalLlmClient | ContradictionJudgeClient | FallbackLlmClient,
  config: PluginConfig,
  userMessage: string,
): Promise<string> {
  const messages: Array<{ role: "user" | "assistant" | "system"; content: string }> = [
    { role: "system", content: CONTRADICTION_JUDGE_PROMPT },
    { role: "user", content: userMessage },
  ];
  if ("chatCompletion" in client && typeof client.chatCompletion === "function") {
    const result = await client.chatCompletion(messages, {
      temperature: 0.1,
      maxTokens: JUDGE_MAX_TOKENS,
      operation: "contradiction-judge",
    });
    return result?.content ?? "";
  }
  // FallbackLlmClient — try OpenAI-compatible chat completions
  if ("complete" in client && typeof (client as Record<string, unknown>).complete === "function") {
    const result = await (client as { complete: (msg: Array<{ role: string; content: string }>) => Promise<{ content: string }> }).complete(messages);
    return result.content ?? "";
  }
  return "";
}

function parseJudgeResponse(
  candidates: string[],
  inputs: ContradictionJudgeInput[],
  inputByKey: ReadonlyMap<string, ContradictionJudgeInput>,
): ContradictionJudgeResult[] {
  const VALID_VERDICTS: ContradictionVerdict[] = ["contradicts", "independent", "duplicates", "needs-user"];
  let conservativeFallback: ContradictionJudgeResult[] | null = null;

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const results: ContradictionJudgeResult[] = [];
      const matchedKeys = new Set<string>();

      for (const item of items) {
        if (!item || typeof item !== "object") continue;

        const verdict = typeof item.verdict === "string" && VALID_VERDICTS.includes(item.verdict as ContradictionVerdict)
          ? (item.verdict as ContradictionVerdict)
          : "needs-user";

        const pairKeyVal = typeof item.pairKey === "string" && item.pairKey.length > 0
          ? item.pairKey
          : null;
        const input = pairKeyVal ? inputByKey.get(pairKeyVal) : null;

        if (!input) continue;

        matchedKeys.add(pairKey(input.memoryIdA, input.memoryIdB));

        const confidence = typeof item.confidence === "number"
          ? Math.min(1, Math.max(0, item.confidence))
          : 0.5;

        results.push({
          memoryIdA: input.memoryIdA,
          memoryIdB: input.memoryIdB,
          verdict,
          rationale: typeof item.rationale === "string" ? item.rationale : "No rationale provided",
          confidence,
        });
      }

      // Backfill any inputs the LLM omitted with needs-user
      for (const inp of inputs) {
        const key = pairKey(inp.memoryIdA, inp.memoryIdB);
        if (!matchedKeys.has(key)) {
          results.push({
            memoryIdA: inp.memoryIdA,
            memoryIdB: inp.memoryIdB,
            verdict: "needs-user",
            rationale: STAND_IN_RATIONALE.omitted,
            confidence: 0,
          });
        }
      }

      if (matchedKeys.size > 0) return results;
      if (results.length > 0 && conservativeFallback === null) {
        conservativeFallback = results;
      }
    } catch {
      continue;
    }
  }

  if (conservativeFallback !== null) return conservativeFallback;

  // All parse attempts failed → needs-user for every input
  return inputs.map((p) => ({
    memoryIdA: p.memoryIdA,
    memoryIdB: p.memoryIdB,
    verdict: "needs-user" as ContradictionVerdict,
    rationale: STAND_IN_RATIONALE.unparsed,
    confidence: 0,
  }));
}

export { pairKey as _pairKey, contentHash as _contentHash };
