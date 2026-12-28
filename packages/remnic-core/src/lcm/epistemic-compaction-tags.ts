/**
 * Epistemic qualifier preservation for LCM compaction (issue #15144).
 *
 * Provisional / draft / tentative caveats are mirrored into explicit
 * `[epistemic:…]` tags on summary text so rollups never harden them into
 * settled facts.
 */

const EPISTEMIC_TAG_PREFIX = "[epistemic:";
const EPISTEMIC_PRESERVATION_SUFFIX = "[/epistemic-preservation]";

const QUALIFIER_PATTERNS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: "provisional", pattern: /\bprovisional(?:ly)?\b/i },
  { id: "draft", pattern: /\bdraft\b/i },
  { id: "tentative", pattern: /\btentative(?:ly)?\b/i },
  { id: "unconfirmed", pattern: /\bunconfirmed\b/i },
  { id: "hypothesis", pattern: /\bhypothesis\b|\bhypothes(?:is|es)\b/i },
  { id: "speculative", pattern: /\bspeculative(?:ly)?\b/i },
  { id: "unverified", pattern: /\bunverified\b/i },
];

export type EpistemicQualifierId = (typeof QUALIFIER_PATTERNS)[number]["id"];

// Bounded qualifier id so a hostile or malformed source cannot copy arbitrary
// text past the summary output limit through the preservation block.
const TAG_LINE_RE = /^\[epistemic:([a-z0-9_-]{1,64})\]\s*$/gm;

/** Detect qualifier ids present in source material (deduped, stable order). */
export function detectEpistemicQualifiers(text: string): EpistemicQualifierId[] {
  const found = new Set<EpistemicQualifierId>();
  for (const { id, pattern } of QUALIFIER_PATTERNS) {
    if (pattern.test(text)) found.add(id);
  }
  return [...found];
}

function extractExistingEpistemicTags(text: string): Set<string> {
  const tags = new Set<string>();
  for (const match of text.matchAll(TAG_LINE_RE)) {
    const id = match[1];
    if (id) tags.add(id);
  }
  return tags;
}

/**
 * Merge qualifier tags from sources into compacted summary text. Existing tags
 * in the summary are preserved; missing qualifiers from sources are appended in
 * a dedicated preservation block.
 */
export function preserveEpistemicQualifiersInCompaction(
  summaryText: string,
  sourceTexts: readonly string[],
): string {
  const needed = new Set<string>();
  for (const src of sourceTexts) {
    for (const id of detectEpistemicQualifiers(src)) needed.add(id);
    for (const id of extractExistingEpistemicTags(src)) needed.add(id);
  }
  if (needed.size === 0) return summaryText;

  const present = extractExistingEpistemicTags(summaryText);
  const toAdd = [...needed].filter((id) => !present.has(id)).sort();
  if (toAdd.length === 0) return summaryText;

  const tagLines = toAdd.map((id) => `${EPISTEMIC_TAG_PREFIX}${id}]`);
  const block = `${tagLines.join("\n")}\n${EPISTEMIC_PRESERVATION_SUFFIX}`;
  const trimmed = summaryText.trimEnd();
  return trimmed.length === 0 ? block : `${trimmed}\n\n${block}`;
}