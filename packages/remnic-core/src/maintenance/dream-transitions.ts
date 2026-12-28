import { z } from "zod";
import type { StorageManager } from "../index.js";
import { inferMemoryStatus, toMemoryPathRel } from "../memory-lifecycle-ledger-utils.js";
import type { MemoryFile } from "../types.js";
import {
  MEMORY_CATEGORY_NAMES,
  type SealedMemoryEnvelope,
  composeMemoryEnvelope,
  isMemoryCategory,
} from "../write-envelope.js";

const id = z
  .string()
  .max(256)
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/);
const content = z.string().trim().min(1).max(32_768);
const category = z.enum(MEMORY_CATEGORY_NAMES.filter(isMemoryCategory));
const parentIds = z
  .array(id)
  .min(2)
  .max(64)
  .refine((ids) => new Set(ids).size === ids.length, "derive requires distinct parents");

/** Storage assigns new IDs. References name active inputs, never speculative output IDs. */
export const dreamTransitionSchema = z.union([
  z.strictObject({ op: z.literal("new"), category, content }),
  z.strictObject({ op: z.literal("update"), targetId: id, content }),
  z.strictObject({ op: z.literal("extend"), targetId: id, content }),
  z.strictObject({ op: z.literal("derive"), parentIds, category, content }),
  z.strictObject({
    op: z.literal("forget"),
    targetId: id,
    expiresAt: z.iso.datetime({ offset: true }).refine((s) => Number.isFinite(Date.parse(s))),
  }),
  z.strictObject({
    op: z.literal("forget"),
    targetId: id,
    ttlMs: z
      .int()
      .positive()
      .refine((ms) => Number.isFinite(new Date(Date.now() + ms).getTime()), "TTL overflows Date"),
  }),
]);
export type DreamTransition = z.infer<typeof dreamTransitionSchema>;
type Operation = DreamTransition["op"];

export interface DreamTransitionReport {
  /** Storage receipts in proposal order, excluding forgets, duplicates and dry runs. */
  writtenIds: string[];
  metrics: {
    proposed: number;
    accepted: number;
    redundant: number;
    counts: Record<Operation, number>;
    /** Shares of the accepted delta, not of the corpus. */
    updateRatio: number;
    deriveRatio: number;
    forgetRatio: number;
    /** Mean novel statement fraction per proposal; a useful expiry scores one. */
    efficiency: number;
  };
}

type Step =
  | { op: "forget"; target: MemoryFile; expiresAt: string }
  | { op: Exclude<Operation, "forget">; parents: MemoryFile[]; envelope: SealedMemoryEnvelope };

export function isLiveDreamMemory(memory: MemoryFile, dir: string, now: number): boolean {
  const fm = memory.frontmatter;
  return (
    inferMemoryStatus(fm, toMemoryPathRel(dir, memory.path)) === "active" &&
    !fm.supersededBy &&
    fm.lifecycleState !== "archived" &&
    (fm.expiresAt === undefined || Date.parse(fm.expiresAt) > now) &&
    (fm.invalid_at === undefined || Date.parse(fm.invalid_at) > now)
  );
}

// Compare whole statements rather than bags of words: a reversal, changed number or
// negation must survive. Reference counts preserve coverage when one copy retires.
function statements(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .split(/(?<=\.)\s+|\n+/u)
    .map((s) => s.trim().replace(/\s+/gu, " ").replace(/\.$/u, ""))
    .filter(Boolean);
}

class DreamDensity {
  private readonly coverage = new Map<string, number>();

  include(text: string, delta: 1 | -1): void {
    for (const statement of statements(text)) {
      const count = (this.coverage.get(statement) ?? 0) + delta;
      if (count > 0) this.coverage.set(statement, count);
      else this.coverage.delete(statement);
    }
  }

  novelty(text: string): number {
    const units = statements(text);
    const novel = new Set(units.filter((s) => !this.coverage.has(s)));
    return novel.size / (units.length || 1);
  }
}

/** Validate the full delta against a single namespace snapshot before the first write. */
function planTransitions(memories: MemoryFile[], input: readonly DreamTransition[], now: number) {
  const transitions = z.array(dreamTransitionSchema).max(128).parse(input);
  const active = new Map<string, MemoryFile>();
  const steps: Step[] = [];
  const expiries = new Map<string, Extract<Step, { op: "forget" }>>();
  const counts = { new: 0, update: 0, extend: 0, derive: 0, forget: 0 };
  const density = new DreamDensity();
  for (const memory of memories) {
    const key = memory.frontmatter.id;
    if (active.has(key)) throw new Error("Ambiguous active dream memory ID");
    active.set(key, memory);
    density.include(memory.content, 1);
  }
  function resolve(key: string) {
    const memory = active.get(key);
    if (!memory) throw new Error("Dream transition requires an active parent");
    return memory;
  }

  let credit = 0;
  for (const transition of transitions) {
    const { op } = transition;
    const parents =
      op === "new" ? [] : op === "derive" ? transition.parentIds.map(resolve) : [resolve(transition.targetId)];
    const target = parents[0];
    if ((op === "update" || op === "forget") && target.frontmatter.policyClass === "protected") {
      throw new Error("Cannot retire a protected dream memory");
    }
    if (op === "forget") {
      const at = "ttlMs" in transition ? now + transition.ttlMs : Date.parse(transition.expiresAt);
      const expiresAt = new Date(at).toISOString();
      // Replays may shorten a TTL, never postpone it.
      if (target.frontmatter.expiresAt && Date.parse(target.frontmatter.expiresAt) <= at) continue;
      // Tightening the same deadline twice only needs one CAS against the original snapshot.
      const existing = expiries.get(transition.targetId);
      if (existing) {
        existing.expiresAt = expiresAt;
      } else {
        const expiry = { op, target, expiresAt } as const;
        expiries.set(transition.targetId, expiry);
        steps.push(expiry);
      }
      if (at <= now) {
        active.delete(transition.targetId);
        density.include(target.content, -1);
      } else {
        active.set(transition.targetId, { ...target, frontmatter: { ...target.frontmatter, expiresAt } });
      }
      if (existing) continue;
      credit++;
    } else {
      const source = op === "update" || op === "extend" ? target.frontmatter : undefined;
      // A consolidation must not launder a time-limited source into a permanent fact.
      const deadline = Math.min(
        ...parents.flatMap(({ frontmatter: fm }) =>
          [fm.expiresAt, fm.invalid_at].flatMap((date) => (date ? [Date.parse(date)] : []))
        )
      );
      const envelope = composeMemoryEnvelope(
        {
          content: transition.content,
          category: op === "new" || op === "derive" ? transition.category : target.frontmatter.category,
          tags: source?.tags,
          entityRef: source?.entityRef,
          subject: source?.subject,
          confidence: source?.confidence,
          ttl: Number.isFinite(deadline) ? new Date(deadline).toISOString() : undefined,
        },
        { source: `dream-${op}` }
      );
      const novelty = density.novelty(envelope.persistedBody);
      if (!novelty) continue;
      steps.push({ op, parents, envelope });
      credit += novelty;
      if (op === "update") {
        active.delete(transition.targetId);
        density.include(target.content, -1);
      }
      density.include(envelope.persistedBody, 1);
    }
    counts[op]++;
  }
  const proposed = transitions.length;
  const accepted = steps.length;
  const metrics = {
    proposed,
    accepted,
    redundant: proposed - accepted,
    counts,
    updateRatio: counts.update / (accepted || 1),
    deriveRatio: counts.derive / (accepted || 1),
    forgetRatio: counts.forget / (accepted || 1),
    efficiency: credit / (proposed || 1),
  };
  return { steps, metrics };
}

/** The regular TTL sweeper owns deletion. Never remove a source before its successor is durable. */
export async function runDreamTransitions(
  storage: StorageManager,
  liveMemories: MemoryFile[],
  transitions: readonly DreamTransition[],
  now: number,
  dryRun: boolean
): Promise<DreamTransitionReport> {
  const { steps, metrics } = planTransitions(liveMemories, transitions, now);
  const writtenIds: string[] = [];
  if (dryRun) return { writtenIds, metrics };
  const actor = "semantic-consolidation";
  for (const step of steps) {
    if (step.op === "forget") {
      const changed = await storage.writeMemoryFrontmatterIfUnchanged(
        step.target,
        { expiresAt: step.expiresAt },
        { actor, reasonCode: "dream-forget" }
      );
      if (!changed) throw new Error("Dream expiry target changed during consolidation");
      continue;
    }
    const lineage = step.parents.map((m) => m.frontmatter.id);
    const written = await storage.writeSealedMemory(step.envelope, {
      actor,
      lineage,
      supersedes: step.op === "update" ? lineage[0] : undefined,
    });
    if (written.tombstoneBlocked) throw new Error("Dream transition blocked by tombstone");
    if (step.op === "update") {
      // Use the round-tripped frontmatter for CAS; serialization normalizes optional fields.
      const candidate = await storage.readMemoryByPath(written.memory.path);
      if (candidate?.frontmatter.id !== written.id || !isLiveDreamMemory(candidate, storage.dir, Date.now())) {
        throw new Error("Dream update has no active successor");
      }
      const superseded = await storage.supersedeMemory(lineage[0], written.id, "dream-update", undefined, {
        actor,
        requireActive: true,
        expectedSnapshot: step.parents[0],
        audit: { source: "dream-update", content: lineage[0] },
      });
      if (!superseded) {
        // A failed acknowledgement may follow a durable supersession. Only quarantine a
        // losing candidate when the predecessor does not already point to it.
        const prior = await storage.readMemoryByPath(step.parents[0].path);
        if (prior?.frontmatter.supersededBy !== written.id) {
          const quarantined = await storage.writeMemoryFrontmatterIfUnchanged(
            candidate,
            { status: "quarantined" },
            { actor, reasonCode: "dream-update-conflict" }
          );
          if (!quarantined) throw new Error("Dream update conflict: candidate also changed");
          throw new Error("Dream update target changed during consolidation");
        }
      }
    }
    writtenIds.push(written.id);
  }
  return { writtenIds, metrics };
}
