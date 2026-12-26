import { summarizeContextPure, type SummarizeFn } from "../context-summary.js";
import { preserveEpistemicQualifiersInCompaction } from "./epistemic-compaction-tags.js";
import { estimateTokens } from "./archive.js";
import type { LcmArchive, LcmMessage } from "./archive.js";
import type { LcmDag } from "./dag.js";

/** Generate a ULID-like ID (timestamp + random). */
function generateNodeId(): string {
  const ts = Date.now().toString(36).padStart(9, "0");
  const rand = Math.random().toString(36).slice(2, 10);
  return `lcm-${ts}-${rand}`;
}

// `SummarizeFn` moved to the shared pure summary seam (context-summary.ts,
// #2347); re-exported here for back-compat with existing imports.
export type { SummarizeFn };

export interface LcmSummarizerConfig {
  leafBatchSize: number;
  rollupFanIn: number;
  maxDepth: number;
  deterministicMaxTokens: number;
  telemetryPrefilterEnabled: boolean;
}

export class LcmSummarizer {
  constructor(
    private readonly archive: LcmArchive,
    private readonly dag: LcmDag,
    private readonly summarizeFn: SummarizeFn,
    private readonly config: LcmSummarizerConfig,
  ) {}

  /**
   * Run incremental summarization for a session.
   * Creates leaf nodes from unsummarized messages, then rolls up as needed.
   *
   * `maxLeafBatches` bounds one pass: the archive read is limited to that
   * many complete batches, so a long backlog never loads the whole
   * unsummarized tail into memory. Remaining batches stay durable in the
   * archive and are picked up by the next pass.
   */
  async summarizeIncremental(
    sessionId: string,
    options: { maxLeafBatches?: number } = {},
  ): Promise<number> {
    let nodesCreated = 0;

    // Phase 1: Create leaf nodes from unsummarized messages
    const maxLeafBatches = options.maxLeafBatches;
    const readLimit =
      maxLeafBatches === undefined
        ? undefined
        : maxLeafBatches * this.config.leafBatchSize;
    const unsummarized = this.archive.getUnsummarizedMessages(sessionId, readLimit);
    if (unsummarized.length >= this.config.leafBatchSize) {
      const batches = chunkArray(unsummarized, this.config.leafBatchSize);
      // Only process complete batches (leave partial for next time)
      const completeBatches = unsummarized.length % this.config.leafBatchSize === 0
        ? batches
        : batches.slice(0, -1);

      for (const batch of completeBatches) {
        // A peer may have committed a smaller batch. Don't skip the still
        // unsummarized remainder by publishing later batches from this read.
        if (!(await this.createLeafNode(sessionId, batch))) break;
        nodesCreated++;
      }
    }

    // Phase 2: Roll up at each depth level
    if (nodesCreated > 0) {
      nodesCreated += await this.rollupAll(sessionId);
    }

    return nodesCreated;
  }

  /** Create a leaf summary node (depth 0) from a batch of messages. */
  private async createLeafNode(
    sessionId: string,
    messages: LcmMessage[],
  ): Promise<boolean> {
    if (messages.length === 0) return false;

    const combinedText = messages
      .map((m) => `[${m.role}] ${m.content}`)
      .join("\n\n");

    const inputTokens = estimateTokens(combinedText);
    const targetTokens = Math.max(64, Math.ceil(inputTokens * 0.25));

    const summary = await this.summarizeWithEscalation(combinedText, targetTokens);
    const summaryText = preserveEpistemicQualifiersInCompaction(summary.text, [combinedText]);

    return this.dag.insertLeafIfCurrent(
      {
        id: generateNodeId(),
        session_id: sessionId,
        depth: 0,
        parent_id: null,
        summary_text: summaryText,
        token_count: estimateTokens(summaryText),
        msg_start: messages[0].turn_index,
        msg_end: messages[messages.length - 1].turn_index,
        escalation: summary.escalation,
        fallback_reason: summary.fallbackReason,
      },
      messages.map((message) => message.id),
    );
  }

  /** Roll up orphan nodes at each depth level up to maxDepth. */
  private async rollupAll(sessionId: string): Promise<number> {
    let totalCreated = 0;

    for (let depth = 0; depth < this.config.maxDepth; depth++) {
      const orphans = this.dag.getOrphanNodesAtDepth(sessionId, depth);
      if (orphans.length < this.config.rollupFanIn) continue;

      const batches = chunkArray(orphans, this.config.rollupFanIn);
      // Only process complete batches
      const completeBatches = orphans.length % this.config.rollupFanIn === 0
        ? batches
        : batches.slice(0, -1);

      for (const batch of completeBatches) {
        const combinedText = batch
          .map((n) => n.summary_text)
          .join("\n\n");

        const inputTokens = estimateTokens(combinedText);
        const targetTokens = Math.max(64, Math.ceil(inputTokens * 0.25));

        const summary = await this.summarizeWithEscalation(combinedText, targetTokens);
        const sourceTexts = batch.map((n) => n.summary_text);
        const summaryText = preserveEpistemicQualifiersInCompaction(summary.text, sourceTexts);

        const created = this.dag.insertRollupIfCurrent(
          {
            id: generateNodeId(),
            session_id: sessionId,
            depth: depth + 1,
            parent_id: null,
            summary_text: summaryText,
            token_count: estimateTokens(summaryText),
            msg_start: batch[0].msg_start,
            msg_end: batch[batch.length - 1].msg_end,
            escalation: summary.escalation,
            fallback_reason: summary.fallbackReason,
          },
          batch.map((n) => n.id),
        );

        if (!created) break;
        totalCreated++;
      }
    }

    return totalCreated;
  }

  /**
   * Three-level escalation, delegated to the shared pure summary seam
   * (context-summary.ts): 0 = normal LLM, 1 = aggressive, 2 = deterministic.
   */
  private async summarizeWithEscalation(
    text: string,
    targetTokens: number,
  ): Promise<{
    text: string;
    escalation: number;
    fallbackReason: string | null;
  }> {
    const { deterministicMaxTokens, telemetryPrefilterEnabled } = this.config;
    const result = await summarizeContextPure(text, targetTokens, "auto", {
      llm: this.summarizeFn,
      deterministicMaxTokens,
      telemetryPrefilterEnabled,
    });
    const escalation = result.escalation ?? 2;
    const fallbackReason =
      result.method === "deterministic" && result.fallback
        ? (result.fallbackReason ?? null)
        : null;
    return { text: result.text, escalation, fallbackReason };
  }
}


function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}
