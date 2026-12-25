/**
 * PAWL counterfactual recall holdout (Workbook #363).
 *
 * A recall that names `holdoutRate` (0.10 to 0.15) withholds that share of
 * the memories it would have injected, and records which memories the session
 * got and which it did not. The first `memory_outcome` reported for the
 * session is credited to every memory of both arms. A memory whose sessions
 * succeed no more often with it than without it is demoted to the `stale`
 * lifecycle state.
 *
 * Off unless a recall asks for it: with no `holdoutRate` nothing is withheld,
 * nothing is recorded, and so nothing is ever demoted.
 *
 * - The arm of a memory is a pure function of (session, memory), so a session
 *   either has a memory for all of its recalls or for none of them.
 * - Only `fact` memories take part. Corrections, preferences, procedures,
 *   decisions, principles and commitments are never withheld.
 * - Demotion writes `lifecycleState: "stale"` and nothing else. A protected
 *   or user-confirmed memory is never demoted, and `memory_promote` undoes it.
 * - Every demotion also appends a structured row to
 *   `state/recall_holdout_retirements.jsonl`, the retirement log of the gate
 *   (timestamp, skill_id, eval_score, threshold, action=retire).
 *
 * This module owns no storage type: the outcome path hands it the two storage
 * calls it needs.
 */

import { createHash } from "node:crypto";
import { appendFile, mkdir, open, readFile, stat } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { log } from "./logger.js";
import { writeFileAtomically } from "./maintenance/atomic-file.js";

export const RECALL_HOLDOUT_MIN_RATE = 0.1;
export const RECALL_HOLDOUT_MAX_RATE = 0.15;
/** Outcomes each arm needs before a memory can be judged. */
export const RECALL_HOLDOUT_MIN_SAMPLES_PER_ARM = 8;
/** A memory survives the gate only when its lift is strictly above this. */
export const RECALL_HOLDOUT_RETIRE_THRESHOLD = 0;

const MAX_PENDING_SESSIONS = 200;
const MAX_ASSIGNMENTS_PER_SESSION = 200;
const MAX_TRACKED_MEMORIES = 5000;
const MAX_DEMOTION_RECORDS = 200;
/** The one category that takes part; every other category is behaviour the model must not lose. */
const HOLDOUT_CATEGORY = "fact";

export type RecallHoldoutArm = "injected" | "withheld";
export type RecallHoldoutOutcome = "success" | "failure";

/**
 * Read a caller's `holdoutRate`. Absent means off; anything outside 0.10 to
 * 0.15 is an error, never a silent default.
 */
export function parseRecallHoldoutRate(rate: number | null | undefined): number | undefined {
  if (rate === undefined || rate === null) return undefined;
  if (!Number.isFinite(rate) || rate < RECALL_HOLDOUT_MIN_RATE || rate > RECALL_HOLDOUT_MAX_RATE) {
    throw new RangeError(
      `holdoutRate must be a number from ${RECALL_HOLDOUT_MIN_RATE} to ${RECALL_HOLDOUT_MAX_RATE}; got ${JSON.stringify(rate)}`
    );
  }
  return rate;
}

/** Position of (session, memory) in [0, 1). Stable across processes and restarts. */
export function recallHoldoutBucket(sessionKey: string, memoryId: string, namespace?: string): number {
  const digest = createHash("sha256")
    .update(JSON.stringify([sessionKey, namespace ?? "", memoryId]))
    .digest();
  return digest.readUInt32BE(0) / 0x1_0000_0000;
}

export interface RecallHoldoutCandidate {
  id: string;
  namespace?: string;
  category: string;
}

export interface RecallHoldoutPlan<T> {
  /** Every result that stays in the response, in its original order. */
  kept: T[];
  /** Eligible results this session does not get. */
  withheld: T[];
  /** Eligible results this session does get. */
  injected: T[];
}

/**
 * Split a recall's results into the two arms.
 *
 * `isInjectable` says whether a result has a row in the injected context.
 * A result with none takes no part: it was not going to reach the model, so
 * withholding it would be no counterfactual.
 */
export function planRecallHoldout<T extends RecallHoldoutCandidate>(
  results: readonly T[],
  options: {
    sessionKey: string | undefined;
    rate: number | undefined;
    isInjectable: (result: T) => boolean;
  }
): RecallHoldoutPlan<T> {
  const plan: RecallHoldoutPlan<T> = { kept: [], withheld: [], injected: [] };
  const sessionKey = options.sessionKey?.trim();
  const rate = options.rate;
  if (rate === undefined || !(rate > 0) || !sessionKey) {
    plan.kept = [...results];
    return plan;
  }
  for (const result of results) {
    if (result.category !== HOLDOUT_CATEGORY || !options.isInjectable(result)) {
      plan.kept.push(result);
      continue;
    }
    if (recallHoldoutBucket(sessionKey, result.id, result.namespace) < rate) {
      plan.withheld.push(result);
    } else {
      plan.kept.push(result);
      plan.injected.push(result);
    }
  }
  return plan;
}

export interface RecallHoldoutArmCounts {
  success: number;
  failure: number;
}

export interface RecallHoldoutMemoryStats {
  memoryId: string;
  namespace?: string;
  injected: RecallHoldoutArmCounts;
  withheld: RecallHoldoutArmCounts;
  updatedAt: string;
}

export interface RecallHoldoutVerdict {
  status: "insufficient" | "positive" | "non_positive";
  /** Success rate with the memory minus success rate without it; null until both arms have enough outcomes. */
  lift: number | null;
  injectedRate: number;
  withheldRate: number;
  injectedSamples: number;
  withheldSamples: number;
}

/** Laplace-smoothed success rate, the same prior Memory Worth uses. */
function smoothedRate(counts: RecallHoldoutArmCounts): number {
  return (counts.success + 1) / (counts.success + counts.failure + 2);
}

/** Compare the two arms of one memory. */
export function evaluateRecallHoldout(
  stats: Pick<RecallHoldoutMemoryStats, "injected" | "withheld">,
  minSamplesPerArm: number = RECALL_HOLDOUT_MIN_SAMPLES_PER_ARM
): RecallHoldoutVerdict {
  const injectedSamples = stats.injected.success + stats.injected.failure;
  const withheldSamples = stats.withheld.success + stats.withheld.failure;
  const injectedRate = smoothedRate(stats.injected);
  const withheldRate = smoothedRate(stats.withheld);
  const base = { injectedRate, withheldRate, injectedSamples, withheldSamples };
  if (injectedSamples < minSamplesPerArm || withheldSamples < minSamplesPerArm) {
    return { status: "insufficient", lift: null, ...base };
  }
  const lift = injectedRate - withheldRate;
  return {
    status: lift > RECALL_HOLDOUT_RETIRE_THRESHOLD ? "positive" : "non_positive",
    lift,
    ...base,
  };
}

/** The frontmatter fields the demotion rule reads. */
export interface RecallHoldoutMemoryView {
  category: string;
  status?: string;
  lifecycleState?: string;
  policyClass?: string;
  verificationState?: string;
}

export type RecallHoldoutDemotionReason =
  | "demote"
  | "insufficient_samples"
  | "positive_lift"
  | "ineligible_category"
  | "protected"
  | "user_confirmed"
  | "already_demoted";

/** Decide whether a verdict demotes a memory. Only `demote` leads to a write. */
export function decideRecallHoldoutDemotion(
  verdict: RecallHoldoutVerdict,
  memory: RecallHoldoutMemoryView
): RecallHoldoutDemotionReason {
  if (verdict.status === "insufficient") return "insufficient_samples";
  if (verdict.status === "positive") return "positive_lift";
  if (memory.category !== HOLDOUT_CATEGORY) return "ineligible_category";
  if (memory.policyClass === "protected") return "protected";
  if (memory.verificationState === "user_confirmed") return "user_confirmed";
  if (memory.status === "archived" || memory.lifecycleState === "stale" || memory.lifecycleState === "archived") {
    return "already_demoted";
  }
  return "demote";
}

interface PendingAssignment {
  id: string;
  namespace?: string;
  arm: RecallHoldoutArm;
}

interface PendingSession {
  sessionKey: string;
  at: string;
  assignments: PendingAssignment[];
}

export interface RecallHoldoutDemotionRecord {
  memoryId: string;
  namespace?: string;
  at: string;
  lift: number;
  injected: RecallHoldoutArmCounts;
  withheld: RecallHoldoutArmCounts;
}

/**
 * One structured row of the retirement log
 * (`state/recall_holdout_retirements.jsonl`), appended every time the holdout
 * gate retires a memory. The holdout judges memories; the row keeps the
 * retirement-log column names: `skill_id` is the memory id, `eval_score` the
 * lift that failed the gate, and `threshold` the score a memory must beat to
 * survive (`RECALL_HOLDOUT_RETIRE_THRESHOLD`).
 */
export interface RecallHoldoutRetirementLogEntry {
  timestamp: string;
  skill_id: string;
  eval_score: number;
  threshold: number;
  action: "retire";
  /** Present when the memory was recorded under a namespace. */
  namespace?: string;
}

interface LedgerState {
  version: 1;
  pending: PendingSession[];
  stats: RecallHoldoutMemoryStats[];
  demotions: RecallHoldoutDemotionRecord[];
}

// The state file is parsed, not trusted. The lists are read row by row so a
// row that does not parse costs only itself.
const armCountsSchema = z.object({
  success: z.number().int().nonnegative(),
  failure: z.number().int().nonnegative(),
});
const assignmentSchema = z.object({
  id: z.string().min(1),
  namespace: z.string().min(1).optional(),
  arm: z.enum(["injected", "withheld"]),
});
const pendingSessionSchema = z.object({
  sessionKey: z.string().min(1),
  at: z.string().catch(""),
  assignments: z.array(z.unknown()),
});
const memoryStatsSchema = z.object({
  memoryId: z.string().min(1),
  namespace: z.string().min(1).optional(),
  injected: armCountsSchema,
  withheld: armCountsSchema,
  updatedAt: z.string().catch(""),
});
const demotionRecordSchema = z.object({
  memoryId: z.string().min(1),
  namespace: z.string().min(1).optional(),
  at: z.string().catch(""),
  lift: z.number(),
  injected: armCountsSchema,
  withheld: armCountsSchema,
});
const ledgerStateSchema = z.object({
  version: z.literal(1),
  pending: z.array(z.unknown()).catch([]),
  stats: z.array(z.unknown()).catch([]),
  demotions: z.array(z.unknown()).catch([]),
});

function memoryKey(memoryId: string, namespace?: string): string {
  return JSON.stringify([namespace ?? "", memoryId]);
}

/**
 * The holdout record of one memory directory: which sessions await an
 * outcome, the per-memory arm counts, and the demotions made from them.
 *
 * Kept in `state/recall_holdout.json`. Every change is written atomically and
 * writes are serialized; rows that do not parse are dropped on load.
 */
export class RecallHoldoutLedger {
  private readonly statePath: string;
  private readonly retirementLogPath: string;
  private readonly now: () => Date;
  private readonly writeStateFile: (filePath: string, content: string) => Promise<void>;
  private pending = new Map<string, PendingSession>();
  private stats = new Map<string, RecallHoldoutMemoryStats>();
  private demotions: RecallHoldoutDemotionRecord[] = [];
  private loading: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    memoryDir: string,
    options: { now?: () => Date; writeStateFile?: (filePath: string, content: string) => Promise<void> } = {}
  ) {
    this.statePath = path.join(memoryDir, "state", "recall_holdout.json");
    this.retirementLogPath = path.join(memoryDir, "state", "recall_holdout_retirements.jsonl");
    this.now = options.now ?? (() => new Date());
    this.writeStateFile =
      options.writeStateFile ??
      (async (filePath, content) => {
        await writeFileAtomically(filePath, content);
      });
  }

  private load(): Promise<void> {
    this.loading ??= (async () => {
      let state: z.infer<typeof ledgerStateSchema>;
      try {
        const parsed = ledgerStateSchema.safeParse(JSON.parse(await readFile(this.statePath, "utf-8")));
        if (!parsed.success) return;
        state = parsed.data;
      } catch {
        // No file yet, or not JSON: the ledger starts empty.
        return;
      }
      for (const row of state.pending) {
        const session = pendingSessionSchema.safeParse(row);
        if (!session.success) continue;
        const assignments: PendingAssignment[] = [];
        for (const item of session.data.assignments) {
          const assignment = assignmentSchema.safeParse(item);
          if (!assignment.success) continue;
          const entry: PendingAssignment = { id: assignment.data.id, arm: assignment.data.arm };
          if (assignment.data.namespace) entry.namespace = assignment.data.namespace;
          assignments.push(entry);
        }
        this.pending.set(session.data.sessionKey, {
          sessionKey: session.data.sessionKey,
          at: session.data.at,
          assignments,
        });
      }
      for (const row of state.stats) {
        const parsed = memoryStatsSchema.safeParse(row);
        if (!parsed.success) continue;
        const { memoryId, namespace, injected, withheld, updatedAt } = parsed.data;
        const stats: RecallHoldoutMemoryStats = { memoryId, injected, withheld, updatedAt };
        if (namespace) stats.namespace = namespace;
        this.stats.set(memoryKey(memoryId, namespace), stats);
      }
      for (const row of state.demotions) {
        const parsed = demotionRecordSchema.safeParse(row);
        if (!parsed.success) continue;
        const { memoryId, namespace, at, lift, injected, withheld } = parsed.data;
        const record: RecallHoldoutDemotionRecord = { memoryId, at, lift, injected, withheld };
        if (namespace) record.namespace = namespace;
        this.demotions.push(record);
      }
    })();
    return this.loading;
  }

  private flush(): Promise<void> {
    const state: LedgerState = {
      version: 1,
      pending: [...this.pending.values()],
      stats: [...this.stats.values()],
      demotions: this.demotions,
    };
    const content = JSON.stringify(state, null, 2);
    const run = this.writeChain.then(async () => {
      await this.writeStateFile(this.statePath, content);
    });
    this.writeChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Record the arms of one recall. A memory already assigned in this session
   * keeps its first arm, so a session's later recalls add only new memories.
   */
  async recordAssignment(input: {
    sessionKey: string;
    injected: readonly Pick<RecallHoldoutCandidate, "id" | "namespace">[];
    withheld: readonly Pick<RecallHoldoutCandidate, "id" | "namespace">[];
  }): Promise<void> {
    const sessionKey = input.sessionKey.trim();
    if (!sessionKey || (input.injected.length === 0 && input.withheld.length === 0)) return;
    await this.load();
    const session = this.pending.get(sessionKey) ?? { sessionKey, at: "", assignments: [] };
    const seen = new Set(session.assignments.map((a) => memoryKey(a.id, a.namespace)));
    const add = (items: readonly Pick<RecallHoldoutCandidate, "id" | "namespace">[], arm: RecallHoldoutArm) => {
      for (const item of items) {
        if (session.assignments.length >= MAX_ASSIGNMENTS_PER_SESSION) return;
        if (!item.id) continue;
        const key = memoryKey(item.id, item.namespace);
        if (seen.has(key)) continue;
        seen.add(key);
        const entry: PendingAssignment = { id: item.id, arm };
        if (item.namespace) entry.namespace = item.namespace;
        session.assignments.push(entry);
      }
    };
    add(input.withheld, "withheld");
    add(input.injected, "injected");
    session.at = this.now().toISOString();
    // Re-insert so the map stays ordered oldest first.
    this.pending.delete(sessionKey);
    this.pending.set(sessionKey, session);
    while (this.pending.size > MAX_PENDING_SESSIONS) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    await this.flush();
  }

  /**
   * Credit one outcome to every memory assigned in the session, then forget
   * the session. Returns the memories it touched; a session with no holdout
   * record, or one already settled, returns none and writes nothing.
   */
  async settleSession(sessionKey: string, outcome: RecallHoldoutOutcome): Promise<RecallHoldoutMemoryStats[]> {
    if (outcome !== "success" && outcome !== "failure") return [];
    const key = sessionKey.trim();
    if (!key) return [];
    await this.load();
    const session = this.pending.get(key);
    if (!session) return [];
    this.pending.delete(key);
    const touched: RecallHoldoutMemoryStats[] = [];
    const updatedAt = this.now().toISOString();
    for (const assignment of session.assignments) {
      const statsKey = memoryKey(assignment.id, assignment.namespace);
      let current = this.stats.get(statsKey);
      if (!current) {
        current = {
          memoryId: assignment.id,
          injected: { success: 0, failure: 0 },
          withheld: { success: 0, failure: 0 },
          updatedAt,
        };
        if (assignment.namespace) current.namespace = assignment.namespace;
      }
      const next: RecallHoldoutMemoryStats = {
        ...current,
        injected: { ...current.injected },
        withheld: { ...current.withheld },
        updatedAt,
      };
      next[assignment.arm][outcome] += 1;
      // Re-insert so the map stays ordered least recently updated first.
      this.stats.delete(statsKey);
      this.stats.set(statsKey, next);
      touched.push(next);
    }
    while (this.stats.size > MAX_TRACKED_MEMORIES) {
      const oldest = this.stats.keys().next().value;
      if (oldest === undefined) break;
      this.stats.delete(oldest);
    }
    await this.flush();
    return touched;
  }

  /** Keep a record of a demotion that was written. */
  async recordDemotion(stats: RecallHoldoutMemoryStats, lift: number): Promise<void> {
    await this.load();
    const record: RecallHoldoutDemotionRecord = {
      memoryId: stats.memoryId,
      at: this.now().toISOString(),
      lift,
      injected: stats.injected,
      withheld: stats.withheld,
    };
    if (stats.namespace) record.namespace = stats.namespace;
    this.demotions.push(record);
    if (this.demotions.length > MAX_DEMOTION_RECORDS) {
      this.demotions = this.demotions.slice(-MAX_DEMOTION_RECORDS);
    }
    await this.flush();
  }

  /**
   * Append one structured row to the retirement log. The log is append-only
   * JSONL, one row per demotion, and the gate never reads it back.
   *
   * A rejected append can leave a row half-written; the tail is never joined
   * to the next row. Before appending, a last byte that is not a newline is
   * pushed onto its own line so every complete row keeps parsing.
   */
  async recordRetirementLog(entry: RecallHoldoutRetirementLogEntry): Promise<void> {
    const run = this.writeChain.then(async () => {
      await mkdir(path.dirname(this.retirementLogPath), { recursive: true });
      let tornTail = false;
      try {
        const { size } = await stat(this.retirementLogPath);
        if (size > 0) {
          const handle = await open(this.retirementLogPath, "r");
          try {
            const last = Buffer.alloc(1);
            await handle.read(last, 0, 1, size - 1);
            tornTail = last[0] !== 0x0a;
          } finally {
            await handle.close();
          }
        }
      } catch {
        // No file yet, or an unreadable tail: appendFile re-raises real write errors.
      }
      await appendFile(this.retirementLogPath, `${tornTail ? "\n" : ""}${JSON.stringify(entry)}\n`, "utf-8");
    });
    this.writeChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async statsFor(memoryId: string, namespace?: string): Promise<RecallHoldoutMemoryStats | null> {
    await this.load();
    return this.stats.get(memoryKey(memoryId, namespace)) ?? null;
  }

  async demotionRecords(): Promise<readonly RecallHoldoutDemotionRecord[]> {
    await this.load();
    return this.demotions;
  }
}

const ledgers = new Map<string, RecallHoldoutLedger>();

/** The one ledger of a memory directory in this process. */
export function recallHoldoutLedgerFor(memoryDir: string): RecallHoldoutLedger {
  const key = path.resolve(memoryDir);
  let ledger = ledgers.get(key);
  if (!ledger) {
    ledger = new RecallHoldoutLedger(key);
    ledgers.set(key, ledger);
  }
  return ledger;
}

/** The two storage calls the outcome path lends this module. */
export interface RecallHoldoutStorage {
  getMemoryById(id: string): Promise<{ frontmatter: RecallHoldoutMemoryView } | null>;
  updateMemoryFrontmatter(id: string, patch: { lifecycleState: "stale"; updated: string }): Promise<boolean>;
}

export interface RecallHoldoutSettlement {
  /** Memories credited with this outcome. */
  settled: number;
  /** Ids demoted to `stale` by this outcome. */
  demoted: string[];
}

/**
 * Settle a session's holdout with its reported outcome and demote the
 * memories the new counts condemn.
 *
 * `storage` is the store of `namespace`, the namespace the caller was already
 * authorized to write. A memory recorded under another namespace is counted
 * and judged but never written here.
 */
export async function settleRecallHoldoutOutcome(options: {
  ledger: RecallHoldoutLedger;
  sessionKey: string | undefined;
  outcome: RecallHoldoutOutcome;
  namespace: string;
  storage: RecallHoldoutStorage;
  now?: () => Date;
}): Promise<RecallHoldoutSettlement> {
  const settlement: RecallHoldoutSettlement = { settled: 0, demoted: [] };
  if (!options.sessionKey?.trim()) return settlement;
  const touched = await options.ledger.settleSession(options.sessionKey, options.outcome);
  settlement.settled = touched.length;
  const appendRetirement = async (stats: RecallHoldoutMemoryStats, lift: number, at: string) => {
    const retirement: RecallHoldoutRetirementLogEntry = {
      timestamp: at,
      skill_id: stats.memoryId,
      eval_score: lift,
      threshold: RECALL_HOLDOUT_RETIRE_THRESHOLD,
      action: "retire",
    };
    if (stats.namespace !== undefined) retirement.namespace = stats.namespace;
    // The log is audit-only: a failed append must not reject a settlement
    // whose demotion already committed, or skip later memories in the loop.
    await options.ledger.recordRetirementLog(retirement).catch((err) => {
      log.debug(`recall holdout retirement log append failed for ${stats.memoryId}: ${err}`);
    });
  };
  for (const stats of touched) {
    const verdict = evaluateRecallHoldout(stats);
    if (verdict.status !== "non_positive" || verdict.lift === null) continue;
    if (stats.namespace !== undefined && stats.namespace !== options.namespace) continue;
    const memory = await options.storage.getMemoryById(stats.memoryId);
    if (!memory || decideRecallHoldoutDemotion(verdict, memory.frontmatter) !== "demote") continue;
    const updated = (options.now ?? (() => new Date()))().toISOString();
    if (!(await options.storage.updateMemoryFrontmatter(stats.memoryId, { lifecycleState: "stale", updated })))
      continue;
    settlement.demoted.push(stats.memoryId);
    try {
      await options.ledger.recordDemotion(stats, verdict.lift);
    } catch (err) {
      // The retirement committed; the audit row is still attempted before the
      // pre-existing history-flush failure propagates.
      await appendRetirement(stats, verdict.lift, updated);
      throw err;
    }
    await appendRetirement(stats, verdict.lift, updated);
  }
  return settlement;
}
