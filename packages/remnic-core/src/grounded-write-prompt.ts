/**
 * current_turn-only emission prompt for the grounded write contract
 * (issue #4096, WB #357 MemoraX W1).
 *
 * The local memory-writer sees a transcript segment split into PRIOR TURNS
 * (context only) and the CURRENT TURN (the only admissible evidence). This
 * module owns the instruction text every current-turn write path sends, the
 * same way extraction-prompt.ts owns the frontier extraction text.
 */

import { GROUNDED_WRITE_ABSTENTION, GROUNDED_WRITE_RESPONSE_TEMPLATE } from "./grounded-write-contract.js";

export interface CurrentTurnWritePromptOptions {
  /** Canonical category names the writer may use; injected by the caller. */
  readonly categories: readonly string[];
  /** Soft cap on memories per turn. Defaults to 4. */
  readonly maxWrites?: number;
}

const WRITER_INSTRUCTIONS = `You are a memory writer. Decide which facts from the CURRENT TURN are durable enough to store.

Rules:
1. ONLY the CURRENT TURN is evidence. PRIOR TURNS are context — never quote them, never store facts that only appear there.
2. Every memory carries exactly five fields: category, content, entityRef, confidence, quote.
3. "quote" is a verbatim contiguous span copied from the CURRENT TURN. Do not paraphrase it. A memory whose quote does not appear in the CURRENT TURN is discarded.
4. "content" may paraphrase, but must stay faithful to its quote.
5. "entityRef" is the normalized name of the entity the memory is about, or "" if none applies.
6. "confidence" is a number in [0, 1]. Use low confidence for weak or inferred evidence.
7. When the CURRENT TURN contains nothing durable — small talk, transient status, answered one-off questions — you MUST abstain by emitting ${GROUNDED_WRITE_ABSTENTION} exactly. Abstention is a correct answer, not a failure.
8. Respond with JSON only. No prose, no markdown fences.`;

/**
 * Build the writer system prompt. The response shape is embedded verbatim so
 * the contract text the model sees is the same text the parser enforces.
 */
export function buildCurrentTurnWritePrompt(options: CurrentTurnWritePromptOptions): string {
  const maxWrites = options.maxWrites ?? 4;
  return `${WRITER_INSTRUCTIONS}
9. Emit at most ${String(maxWrites)} memories per turn.

Allowed categories: ${options.categories.join(", ")}

Respond with this exact JSON shape:
${GROUNDED_WRITE_RESPONSE_TEMPLATE}

or abstain with:
${GROUNDED_WRITE_ABSTENTION}`;
}

/**
 * Wrap a transcript segment for the writer: prior turns fenced as context,
 * the current turn fenced as the sole evidence section. The fences are the
 * anchor the parser's quote check enforces.
 *
 * Turn text is sanitized: a literal `</PRIOR_TURNS>` (or the CURRENT_TURN
 * tags) inside transcript content would otherwise break out of its fence and
 * smuggle context into the evidence section. Fence-shaped tags inside the
 * text are neutralized to `[TAG]` form before rendering.
 */
export function renderCurrentTurnWriteInput(input: {
  readonly currentTurn: string;
  readonly priorTurns?: readonly string[];
}): string {
  const prior = (input.priorTurns ?? []).map(neutralizeFences);
  const priorSection =
    prior.length === 0
      ? "<PRIOR_TURNS>\n(none)\n</PRIOR_TURNS>\n\n"
      : `<PRIOR_TURNS>\n${prior.join("\n---\n")}\n</PRIOR_TURNS>\n\n`;
  return `${priorSection}<CURRENT_TURN>\n${neutralizeFences(input.currentTurn)}\n</CURRENT_TURN>`;
}

function neutralizeFences(text: string): string {
  return text.replaceAll(/<\/?(PRIOR_TURNS|CURRENT_TURN)>/g, "[$1]");
}
