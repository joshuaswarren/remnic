/**
 * Knowledge records: what an agent checked, kept apart from what it was told.
 * (Workbook #316, after OpenTeam's shared knowledge store: `know fact` and
 * `know fail`.)
 *
 * - `know_fact`: a claim the writer confirmed.
 * - `know_fail`: a claim the writer ruled out. A closed dead end, so that the
 *   next agent does not try it again.
 *
 * Both need evidence: a guess is not knowledge. Remnic stores the evidence and
 * does not check it.
 *
 * The kind lives in the memory text and in a reserved tag. The text carries it
 * through every recall surface, search backend and snippet, so a ruled-out claim
 * is never read as a true one; each line names the kind, because a search
 * snippet can hold one line alone. The tag is what code reads. The kind is not a
 * structured attribute on purpose: a newer memory supersedes an older one with
 * the same entity and a different attribute value, so a dead end would retire a
 * confirmed fact about the same thing.
 */
import { z } from "zod";

export const KnowledgeKindSchema = z.enum(["know_fact", "know_fail"]);
export type KnowledgeKind = z.infer<typeof KnowledgeKindSchema>;

const LABELS = {
  know_fact: { claim: "Verified fact", evidence: "Evidence for this verified fact" },
  know_fail: { claim: "Ruled out", evidence: "Evidence this is ruled out" },
} satisfies Record<KnowledgeKind, { claim: string; evidence: string }>;

/** The kind of a stored memory, from its reserved tag. */
export function knowledgeKindOf(memory: { tags?: readonly string[] }): KnowledgeKind | undefined {
  return KnowledgeKindSchema.options.find((kind) => memory.tags?.includes(kind));
}

export interface KnowledgeRecordInput {
  kind: KnowledgeKind;
  claim: string;
  evidence: string;
  tags?: readonly string[];
}

/** What a knowledge record is stored as. */
export interface StoredKnowledgeRecord {
  content: string;
  tags: string[];
}

/**
 * True when `content` already carries the composed record for `kind`: the
 * access boundary re-validates a transport-parsed envelope, and the folded
 * record shape must re-parse as the same record instead of reading as a bare
 * reserved tag. Both values must be non-empty — the same rule the raw
 * `knowledge`/`evidence` fields enforce — and the content must be exactly the
 * two labelled lines, so extra text cannot ride in under the reserved tag.
 */
export function isComposedKnowledgeRecord(kind: KnowledgeKind, content: string): boolean {
  const label = LABELS[kind];
  const [claim, evidence, extra] = content.split("\n");
  if (extra !== undefined) return false;
  const claimValue = claim?.startsWith(`${label.claim}: `) ? claim.slice(label.claim.length + 2).trim() : "";
  const evidenceValue = evidence?.startsWith(`${label.evidence}: `) ? evidence.slice(label.evidence.length + 2).trim() : "";
  return claimValue !== "" && evidenceValue !== "";
}

export function composeKnowledgeRecord(record: KnowledgeRecordInput): StoredKnowledgeRecord {
  const label = LABELS[record.kind];
  const [claim, evidence] = [record.claim, record.evidence].map((text) => text.replace(/\s+/g, " ").trim());
  return {
    content: `${label.claim}: ${claim}\n${label.evidence}: ${evidence}`,
    tags: [...new Set([record.kind, ...(record.tags ?? [])])],
  };
}
