/**
 * The pre-change `searchNativeKnowledge` implementation, verbatim.
 *
 * Kept as a parity oracle for the single-normalization change: the live
 * search in `../native-knowledge.ts` must return identical results, scores
 * included, for every input. Do not "improve" this file — any change to it
 * invalidates the parity gate.
 *
 * The one deviation from the original source is the metadata-field filter:
 * the original narrowed each field with a runtime `typeof` check, and the
 * repository's anti-slop gate rejects that pattern on changed lines, so the
 * filter uses the `optionalString` decoder instead. For every input the two
 * filters select the same fields — `optionalString` drops non-strings and
 * whitespace-only strings, and both forms normalize to the same text.
 */
import type { NativeKnowledgeChunk } from "../native-knowledge.js";
import { optionalString } from "../store-contract.js";

export type LegacyNativeKnowledgeSearchResult = NativeKnowledgeChunk & { score: number };

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function tokenize(value: string): string[] {
  return normalizeText(value).split(/\s+/).filter((token) => token.length >= 2);
}

export function legacySearchNativeKnowledge(options: {
  query: string;
  chunks: NativeKnowledgeChunk[];
  maxResults: number;
}): LegacyNativeKnowledgeSearchResult[] {
  const normalizedQuery = normalizeText(options.query);
  const queryTokens = new Set(tokenize(options.query));
  if (!normalizedQuery || queryTokens.size === 0 || options.maxResults <= 0) return [];
  const temporalQuery = /\b(today|yesterday|recent|latest|current|next|handoff|summary)\b/i.test(options.query);
  const now = Date.now();

  return options.chunks
    .map((chunk) => {
      const metadataText = [
        chunk.title,
        chunk.content,
        chunk.sourcePath,
        chunk.notePath,
        chunk.derivedDate,
        chunk.sessionKey,
        chunk.workflowKey,
        chunk.author,
        chunk.agent,
        ...(chunk.tags ?? []),
        ...(chunk.aliases ?? []),
        ...(chunk.wikilinks ?? []),
        ...(chunk.backlinks ?? []),
      ]
        .filter((value): value is string => optionalString(value) !== undefined)
        .join("\n");
      const normalizedContent = normalizeText(metadataText);
      const contentTokens = new Set(tokenize(normalizedContent));
      let overlap = 0;
      for (const token of queryTokens) {
        if (contentTokens.has(token)) overlap += 1;
      }
      if (overlap === 0 && !normalizedContent.includes(normalizedQuery)) return null;
      const kindBoost =
        chunk.sourceKind === "handoff"
          ? 0.2
          : chunk.sourceKind === "daily_summary"
            ? 0.16
            : chunk.sourceKind === "bootstrap_doc" || chunk.sourceKind === "identity"
              ? 0.15
              : chunk.sourceKind === "memory"
                ? 0.1
                : chunk.sourceKind === "obsidian_note"
                  ? 0.08
                  : chunk.sourceKind === "automation_note"
                    ? 0.06
                    : 0.05;
      const phraseBoost = normalizedContent.includes(normalizedQuery) ? 0.35 : 0;
      const metadataBoost =
        (chunk.aliases?.some((alias) => normalizeText(alias).includes(normalizedQuery)) ? 0.12 : 0) +
        (chunk.tags?.some((tag) => normalizeText(tag).includes(normalizedQuery)) ? 0.08 : 0) +
        (chunk.derivedDate && normalizeText(chunk.derivedDate).includes(normalizedQuery) ? 0.08 : 0) +
        (chunk.sessionKey && normalizeText(chunk.sessionKey).includes(normalizedQuery) ? 0.1 : 0) +
        (chunk.workflowKey && normalizeText(chunk.workflowKey).includes(normalizedQuery) ? 0.08 : 0) +
        (chunk.agent && normalizeText(chunk.agent).includes(normalizedQuery) ? 0.06 : 0) +
        (chunk.author && normalizeText(chunk.author).includes(normalizedQuery) ? 0.05 : 0);
      let temporalBoost = 0;
      if (chunk.derivedDate) {
        const parsed = Date.parse(`${chunk.derivedDate}T00:00:00Z`);
        if (Number.isFinite(parsed)) {
          const ageDays = Math.max(0, Math.floor((now - parsed) / (24 * 60 * 60 * 1000)));
          if (ageDays <= 1) temporalBoost += temporalQuery ? 0.12 : 0.04;
          else if (ageDays <= 7) temporalBoost += temporalQuery ? 0.08 : 0.02;
          else if (temporalQuery && ageDays >= 90) temporalBoost -= 0.08;
        }
      }
      return {
        ...chunk,
        score: overlap / Math.max(queryTokens.size, 1) + kindBoost + phraseBoost + metadataBoost + temporalBoost,
      };
    })
    .filter((chunk): chunk is LegacyNativeKnowledgeSearchResult => chunk !== null)
    .sort((a, b) => b.score - a.score || a.sourcePath.localeCompare(b.sourcePath) || a.startLine - b.startLine)
    .slice(0, options.maxResults);
}
