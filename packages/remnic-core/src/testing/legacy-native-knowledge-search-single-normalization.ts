/**
 * The single-normalization `searchNativeKnowledge` implementation, verbatim.
 *
 * Kept as a parity oracle for the token-presence change: the live search in
 * `../native-knowledge.ts` must return identical results, scores included,
 * for every input. Do not "improve" this file — any change to it invalidates
 * the parity gate.
 *
 * The field decoder matches the one the live search uses (`optionalString`
 * from the shared store contract) so both arms select the same fields.
 */
import type { NativeKnowledgeChunk } from "../native-knowledge.js";
import { optionalString } from "../store-contract.js";

export type LegacySingleNormalizationSearchResult = NativeKnowledgeChunk & { score: number };

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function legacySearchNativeKnowledge(options: {
  query: string;
  chunks: NativeKnowledgeChunk[];
  maxResults: number;
}): LegacySingleNormalizationSearchResult[] {
  const normalizedQuery = normalizeText(options.query);
  // `normalizeText` output is space-separated with no whitespace runs, so
  // splitting on " " yields the same tokens as the previous `split(/\s+/)`.
  const queryTokens = new Set(normalizedQuery.split(" ").filter((token) => token.length >= 2));
  if (!normalizedQuery || queryTokens.size === 0 || options.maxResults <= 0) return [];
  const temporalQuery = /\b(today|yesterday|recent|latest|current|next|handoff|summary)\b/i.test(options.query);
  const now = Date.now();

  return options.chunks
    .map((chunk) => {
      // One normalization pass per field. The previous code joined the raw
      // fields, normalized the joined text, normalized it a second time inside
      // `tokenize`, then normalized seven metadata fields a third time for the
      // boost. `normalizeText` is idempotent and its output is space-separated
      // with no whitespace runs, so the joined normalized fields reproduce the
      // previous normalized text exactly.
      const normalizedFields: string[] = [];
      const normalizeField = (value: string | undefined): string => {
        const decoded = optionalString(value);
        if (decoded === undefined) return "";
        const normalized = normalizeText(decoded);
        if (normalized.length > 0) normalizedFields.push(normalized);
        return normalized;
      };
      normalizeField(chunk.title);
      normalizeField(chunk.content);
      normalizeField(chunk.sourcePath);
      normalizeField(chunk.notePath);
      const normalizedDerivedDate = normalizeField(chunk.derivedDate);
      const normalizedSessionKey = normalizeField(chunk.sessionKey);
      const normalizedWorkflowKey = normalizeField(chunk.workflowKey);
      const normalizedAuthor = normalizeField(chunk.author);
      const normalizedAgent = normalizeField(chunk.agent);
      const normalizedTags = (chunk.tags ?? []).map(normalizeField);
      const normalizedAliases = (chunk.aliases ?? []).map(normalizeField);
      for (const wikilink of chunk.wikilinks ?? []) normalizeField(wikilink);
      for (const backlink of chunk.backlinks ?? []) normalizeField(backlink);

      const normalizedContent = normalizedFields.join(" ");
      const contentTokens = new Set(normalizedContent.split(" ").filter((token) => token.length >= 2));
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
        (normalizedAliases.some((alias) => alias.includes(normalizedQuery)) ? 0.12 : 0) +
        (normalizedTags.some((tag) => tag.includes(normalizedQuery)) ? 0.08 : 0) +
        (normalizedDerivedDate && normalizedDerivedDate.includes(normalizedQuery) ? 0.08 : 0) +
        (normalizedSessionKey && normalizedSessionKey.includes(normalizedQuery) ? 0.1 : 0) +
        (normalizedWorkflowKey && normalizedWorkflowKey.includes(normalizedQuery) ? 0.08 : 0) +
        (normalizedAgent && normalizedAgent.includes(normalizedQuery) ? 0.06 : 0) +
        (normalizedAuthor && normalizedAuthor.includes(normalizedQuery) ? 0.05 : 0);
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
    .filter((chunk): chunk is LegacySingleNormalizationSearchResult => chunk !== null)
    .sort((a, b) => b.score - a.score || a.sourcePath.localeCompare(b.sourcePath) || a.startLine - b.startLine)
    .slice(0, options.maxResults);
}
