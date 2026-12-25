/**
 * Who a piece of turn text comes from.
 *
 * Agent hosts deliver relayed messages from other agents, and their own
 * notices, as `role: "user"` turns. The role alone therefore does not show
 * that a person said something. Text without a known marker in a user turn
 * counts as the person's own words.
 */
export const SOURCE_TIERS = ["human_explicit", "agent_inferred", "peer_forwarded"] as const;
export type SourceTier = (typeof SOURCE_TIERS)[number];

interface TextSegment {
  tier: SourceTier;
  start: number;
  end: number;
}

/** A relay names its sender and says that a machine wrote the message. */
const RELAY_HEADER = /^[ \t]*\[From [^\]\n]{1,80}\][ \t]+MACHINE-GENERATED\b/m;
const HOST_BLOCK_OPEN = /<(system-reminder|system-notice|system-interrupt|advisory)(?=[\s>])/g;

/** Host blocks in order. A block that never closes stays ordinary text. */
function hostBlocks(text: string): TextSegment[] {
  const blocks: TextSegment[] = [];
  const unclosed = new Set<string>();
  const open = new RegExp(HOST_BLOCK_OPEN);
  for (let match = open.exec(text); match; match = open.exec(text)) {
    const name = match[1]!;
    if (unclosed.has(name)) continue;
    // Each scan stops at the next "<", so crafted text cannot make it quadratic.
    const nextTag = text.indexOf("<", open.lastIndex);
    if (nextTag < 0) break;
    if (!text.slice(open.lastIndex, nextTag).includes(">")) continue;
    const close = `</${name}>`;
    const closeAt = text.indexOf(close, open.lastIndex);
    if (closeAt < 0) {
      unclosed.add(name);
      continue;
    }
    const end = closeAt + close.length;
    blocks.push({ tier: "agent_inferred", start: match.index, end });
    open.lastIndex = end;
  }
  return blocks;
}

/**
 * Splits the text of a user turn by source. Everything after a relay header
 * belongs to the relay, because a relay does not mark where it ends.
 */
function segmentUserText(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let tier: SourceTier = "human_explicit";
  const addGap = (start: number, end: number): void => {
    const gap = text.slice(start, end);
    const header = tier === "human_explicit" ? RELAY_HEADER.exec(gap) : null;
    const relayAt = header ? start + header.index : end;
    if (text.slice(start, relayAt).trim()) segments.push({ tier, start, end: relayAt });
    if (!header) return;
    tier = "peer_forwarded";
    segments.push({ tier, start: relayAt, end });
  };
  let cursor = 0;
  for (const block of hostBlocks(text)) {
    addGap(cursor, block.start);
    segments.push(block);
    cursor = block.end;
  }
  addGap(cursor, text.length);
  return segments;
}

/** The part of a user turn that the person wrote; empty when there is none. */
export function humanAuthoredText(text: string): string {
  const segments = segmentUserText(text);
  if (segments.every((segment) => segment.tier === "human_explicit")) return text;
  return segments
    .filter((segment) => segment.tier === "human_explicit")
    .map((segment) => text.slice(segment.start, segment.end).trim())
    .join("\n");
}

/**
 * The tier of a quote inside a turn. Without offsets, or when the quote spans
 * several sources, the answer is the least trusted tier it may come from.
 */
export function sourceTierOf(
  role: "user" | "assistant",
  text: string,
  span?: { charStart: number; charEnd: number },
): SourceTier {
  if (role !== "user") return "agent_inferred";
  const tiers = new Set(
    segmentUserText(text)
      .filter((segment) => !span || (segment.start < span.charEnd && segment.end > span.charStart))
      .map((segment) => segment.tier),
  );
  if (tiers.has("peer_forwarded")) return "peer_forwarded";
  return tiers.has("agent_inferred") ? "agent_inferred" : "human_explicit";
}

/** True when every source of a memory is relayed text. Unlabeled sources do not count as relayed. */
export function isPeerForwardedOnly(sources: ReadonlyArray<{ tier?: SourceTier }> | undefined): boolean {
  return sources !== undefined && sources.length > 0 && sources.every((source) => source.tier === "peer_forwarded");
}
