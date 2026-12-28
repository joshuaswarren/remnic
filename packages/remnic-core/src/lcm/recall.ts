import type { LcmDag, SummaryRange } from "./dag.js";
import type { LcmArchive } from "./archive.js";

export interface LcmRecallConfig {
  freshTailTurns: number;
  budgetChars: number;
}

export interface LcmSummarySelectionReceipt {
  id: string;
  depth: number;
  msgStart: number;
  msgEnd: number;
  /** Half-open offsets within the returned compressed-history string. */
  entryStart: number;
  entryEnd: number;
}

export interface LcmRecallWithTraceResult {
  text: string;
  selectedSummaries: LcmSummarySelectionReceipt[];
}

/**
 * Assemble a compressed session history section from the summary DAG.
 *
 * Strategy:
 * 1. For the "fresh tail" (most recent N turns), use leaf-level summaries for maximum detail.
 * 2. For older portions, use the deepest available summary nodes (most compressed).
 * 3. Fill within budget, prioritizing recent content. The output stays in chronological order.
 */
export function assembleCompressedHistory(
  dag: LcmDag,
  archive: LcmArchive,
  sessionId: string,
  config: LcmRecallConfig,
): string {
  return assembleCompressedHistoryWithTrace(dag, archive, sessionId, config).text;
}

export function assembleCompressedHistoryWithTrace(
  dag: LcmDag,
  archive: LcmArchive,
  sessionId: string,
  config: LcmRecallConfig,
): LcmRecallWithTraceResult {
  const maxTurn = archive.getMaxTurnIndex(sessionId);
  if (maxTurn < 0) return { text: "", selectedSummaries: [] };

  const freshTailStart = Math.max(0, maxTurn - config.freshTailTurns + 1);
  const nodes = dag.getSelectedHistoryNodes(sessionId, (ranges) => {
    const old = selectBestCoverage(ranges, 0, freshTailStart - 1);
    // Depth-zero ranges are already in start order. Include leaves that straddle the tail boundary.
    const fresh = ranges.filter(
      (node) => node.depth === 0 && node.msg_end >= freshTailStart && node.msg_end <= maxTurn,
    );
    return old.concat(fresh);
  });
  const entries = nodes.map((node) => ({
    node,
    text: node.msg_end >= freshTailStart
      ? `**Recent (turns ${node.msg_start}-${node.msg_end})**:\n${node.summary_text}`
      : `**${formatRangeLabel(node, maxTurn)}** (depth ${node.depth}):\n${node.summary_text}`,
  }));

  // Spend the budget from the newest entry back, so a tight budget drops old history and not the recent turns.
  // An entry that does not fit is skipped, so a shorter, older one can still use the space.
  const selected: typeof entries = [];
  let usedChars = 0;
  for (const entry of entries.reverse()) {
    if (usedChars + entry.text.length > config.budgetChars) continue;
    selected.unshift(entry);
    usedChars += entry.text.length;
  }

  if (selected.length === 0) return { text: "", selectedSummaries: [] };

  const prefix = "## Session History (Compressed)\n\n";
  const text = `${prefix}${selected.map((entry) => entry.text).join("\n\n")}`;
  let entryStart = prefix.length;
  const selectedSummaries = selected.map(({ node, text: entryText }) => {
    const entryEnd = entryStart + entryText.length;
    const receipt: LcmSummarySelectionReceipt = {
      id: node.id,
      depth: node.depth,
      msgStart: node.msg_start,
      msgEnd: node.msg_end,
      entryStart,
      entryEnd,
    };
    entryStart = entryEnd + 2;
    return receipt;
  });
  return { text, selectedSummaries };
}

/**
 * Select the best coverage for a turn range.
 * Prefers deeper (more compressed) nodes. Avoids overlapping coverage.
 */
function selectBestCoverage(
  allNodes: SummaryRange[],
  fromTurn: number,
  toTurn: number,
): SummaryRange[] {
  // Filter to nodes fully contained in the requested range. Straddling nodes
  // would duplicate protected fresh-tail turns while still emitting their full
  // summary text and range label.
  const candidates = allNodes.filter(
    (n) => n.msg_start >= fromTurn && n.msg_end <= toTurn,
  );

  if (candidates.length === 0) return [];

  // Sort by msg_start ascending, then depth descending (prefer deeper at same position)
  candidates.sort((a, b) => {
    if (a.msg_start !== b.msg_start) return a.msg_start - b.msg_start;
    return b.depth - a.depth;
  });

  // Greedily select non-overlapping nodes, preferring deeper coverage.
  const selected: SummaryRange[] = [];
  let coveredUpTo = fromTurn - 1;

  for (const node of candidates) {
    if (node.msg_start > coveredUpTo) {
      selected.push(node);
      coveredUpTo = node.msg_end;
      if (coveredUpTo >= toTurn) break;
    }
  }

  return selected;
}

function formatRangeLabel(node: SummaryRange, maxTurn: number): string {
  const startPct = Math.round((node.msg_start / Math.max(1, maxTurn)) * 100);
  const endPct = Math.round((node.msg_end / Math.max(1, maxTurn)) * 100);

  if (startPct < 33) return `Early session (turns ${node.msg_start}-${node.msg_end})`;
  if (endPct < 66) return `Mid session (turns ${node.msg_start}-${node.msg_end})`;
  return `Later session (turns ${node.msg_start}-${node.msg_end})`;
}
