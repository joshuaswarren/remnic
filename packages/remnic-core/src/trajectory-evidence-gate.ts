/**
 * trajectory-evidence-gate.ts — trajectory-window evidence gating for
 * procedural/skill memory edits (WB #303, clean-room transfer of EXP-016).
 *
 * Mirrors Continual Harness reset-free refinement: an automated edit to a
 * procedural/skill memory must cite trajectory evidence from a bounded
 * window, and the pre-edit state must be snapshotted so the edit is
 * rollbackable. No LLM, no clock, no I/O — the caller supplies turns,
 * the window, and a snapshot store; this module only gates and records.
 *
 * Shape (mirrors `extraction-evidence-class.ts`):
 * - Pure decision core: turns + window + memory ids in, gate decision out.
 * - Rollback is a capture/apply/restore contract backed by caller-provided
 *   store callbacks so tests need no filesystem.
 * - Every deny/revert carries a stable reason id for shadow-mode telemetry.
 */

/** One trajectory turn reduced to what the gate needs. */
export interface TrajectoryTurn {
  /** Monotonic turn index in the trajectory. */
  index: number;
  /** ISO-8601 timestamp the turn happened. */
  at: string;
  /** Turn role: only `tool` turns count as execution evidence. */
  role: "user" | "assistant" | "tool";
  /** True when the turn records an execution of the procedure. */
  outcome?: "success" | "failure" | "unknown";
  /** Memory ids the turn touches (procedures/skills it exercised). */
  memoryIds?: readonly string[];
}

export interface EvidenceWindow {
  /** Inclusive first turn index of the window. */
  fromIndex: number;
  /** Inclusive last turn index of the window. */
  toIndex: number;
}

export interface TrajectoryGateRequest {
  /** The memory (procedure or skill) an edit targets. */
  memoryId: string;
  /**
   * Category of the memory. Gating applies to `procedure` and `skill`;
   * other categories pass through ungated (`trajectory_gate_category_not_gated`)
   * so callers can route every memory edit through one gate.
   */
  category: string;
  /** The candidate edit, as a one-line rationale. */
  editRationale: string;
  /** Trajectory turns, ascending by index. */
  turns: readonly TrajectoryTurn[];
  /** The window accepted turns may come from. */
  window: EvidenceWindow;
  /** Minimum successful executions required inside the window. */
  minSuccesses: number;
}

export type TrajectoryGateDecision = "allow" | "deny";

export interface TrajectoryGateResult {
  decision: TrajectoryGateDecision;
  /** Stable rule id: `trajectory_gate_<rule>`. */
  reason: string;
  /** Turn indexes the gate counted as supporting evidence (allow only). */
  evidenceTurnIndexes: number[];
}

const CATEGORY_IS_GATED: Record<string, boolean> = {
  procedure: true,
  skill: true,
  fact: false,
  preference: false,
  correction: false,
  entity: false,
  decision: false,
  relationship: false,
  principle: false,
  commitment: false,
  moment: false,
  rule: false,
  reasoning_trace: false,
};

/** Pure gate: no clock, no I/O, deterministic for the same input. */
export function evaluateTrajectoryGate(request: TrajectoryGateRequest): TrajectoryGateResult {
  if (!CATEGORY_IS_GATED[request.category]) {
    return { decision: "allow", reason: "trajectory_gate_category_not_gated", evidenceTurnIndexes: [] };
  }
  if (request.window.toIndex < request.window.fromIndex) {
    return { decision: "deny", reason: "trajectory_gate_window_inverted", evidenceTurnIndexes: [] };
  }
  if (request.minSuccesses < 1) {
    return { decision: "deny", reason: "trajectory_gate_min_successes_zero", evidenceTurnIndexes: [] };
  }
  const inWindow = request.turns.filter(
    (t) => t.index >= request.window.fromIndex && t.index <= request.window.toIndex,
  );
  const evidence = inWindow.filter(
    (t) =>
      t.role === "tool" && t.outcome === "success" && (t.memoryIds ?? []).includes(request.memoryId),
  );
  if (evidence.length < request.minSuccesses) {
    return {
      decision: "deny",
      reason: "trajectory_gate_insufficient_success_evidence",
      evidenceTurnIndexes: evidence.map((t) => t.index),
    };
  }
  return {
    decision: "allow",
    reason: "trajectory_gate_evidence_met",
    evidenceTurnIndexes: evidence.map((t) => t.index),
  };
}

/**
 * Rollbackable snapshot store for one gated edit. `capture` reads the
 * pre-edit state; `restore` puts it back. Implementations decide where the
 * snapshot lives (memory, page-version, file) — this module only sequences.
 */
export interface RollbackSnapshotStore<S> {
  capture(memoryId: string): Promise<S>;
  restore(memoryId: string, snapshot: S): Promise<void>;
}

export interface TrajectoryEditOutcome<S> {
  applied: boolean;
  /** True when the apply failed and the snapshot was restored. */
  rolledBack: boolean;
  /** The captured pre-edit state, when capture succeeded. */
  snapshot: S | null;
  /** Stable reason id (`trajectory_gate_<rule>` or `trajectory_gate_apply_failed`). */
  reason: string;
}

/**
 * Apply a gated edit with rollback. Sequencing guarantees:
 * - deny → nothing runs, no snapshot taken;
 * - capture fails → nothing runs, the capture error propagates;
 * - apply fails → `restore` runs, outcome records the rollback.
 * Old state is preserved before new state is written (rule-25 shape).
 */
export async function applyGatedEdit<S>(
  request: TrajectoryGateRequest,
  gate: TrajectoryGateResult,
  store: RollbackSnapshotStore<S>,
  apply: (memoryId: string) => Promise<void>,
): Promise<TrajectoryEditOutcome<S>> {
  if (gate.decision === "deny") {
    return { applied: false, rolledBack: false, snapshot: null, reason: gate.reason };
  }
  const snapshot = await store.capture(request.memoryId);
  try {
    await apply(request.memoryId);
    return { applied: true, rolledBack: false, snapshot, reason: gate.reason };
  } catch {
    await store.restore(request.memoryId, snapshot);
    return {
      applied: false,
      rolledBack: true,
      snapshot,
      reason: "trajectory_gate_apply_failed",
    };
  }
}

/** Revert an applied edit using its recorded snapshot. */
export async function revertGatedEdit<S>(
  memoryId: string,
  snapshot: S,
  store: RollbackSnapshotStore<S>,
): Promise<void> {
  await store.restore(memoryId, snapshot);
}
