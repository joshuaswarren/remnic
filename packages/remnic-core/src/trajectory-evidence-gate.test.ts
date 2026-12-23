import assert from "node:assert/strict";
import test from "node:test";

import {
  applyGatedEdit,
  evaluateTrajectoryGate,
  revertGatedEdit,
  type RollbackSnapshotStore,
  type TrajectoryGateRequest,
  type TrajectoryTurn,
} from "./trajectory-evidence-gate.js";
import {
  applyEvalBoundary,
  hasContaminationRisk,
  isContaminatedNamespace,
  type EvalBoundaryConfig,
} from "./eval-contamination-boundary.js";

const turn = (over: Partial<TrajectoryTurn> & { index: number }): TrajectoryTurn => ({
  at: "2026-12-22T00:00:00Z",
  role: "user",
  ...over,
});

const baseRequest = (over: Partial<TrajectoryGateRequest> = {}): TrajectoryGateRequest => ({
  memoryId: "proc-deploy",
  category: "procedure",
  editRationale: "step 3 flag renamed",
  turns: [],
  window: { fromIndex: 0, toIndex: 10 },
  minSuccesses: 2,
  ...over,
});

// ---- gate: category + window + min successes -------------------------------

test("allows non-gated categories without evidence", () => {
  const g = evaluateTrajectoryGate(baseRequest({ category: "fact" }));
  assert.equal(g.decision, "allow");
  assert.equal(g.reason, "trajectory_gate_category_not_gated");
});

test("gates only procedure and skill, not inherited object keys", () => {
  for (const category of ["constructor", "toString", "__proto__"]) {
    const g = evaluateTrajectoryGate(baseRequest({ category }));
    assert.equal(g.reason, "trajectory_gate_category_not_gated", category);
  }
  assert.equal(evaluateTrajectoryGate(baseRequest({ category: "skill" })).decision, "deny");
});

test("denies inverted windows", () => {
  const g = evaluateTrajectoryGate(baseRequest({ window: { fromIndex: 5, toIndex: 2 } }));
  assert.equal(g.decision, "deny");
  assert.equal(g.reason, "trajectory_gate_window_inverted");
});

test("denies zero min successes", () => {
  const g = evaluateTrajectoryGate(baseRequest({ minSuccesses: 0 }));
  assert.equal(g.decision, "deny");
  assert.equal(g.reason, "trajectory_gate_min_successes_zero");
});

test("denies a success threshold that is not a finite number", () => {
  for (const minSuccesses of [Number.NaN, Number.POSITIVE_INFINITY]) {
    const g = evaluateTrajectoryGate(baseRequest({ minSuccesses }));
    assert.equal(g.decision, "deny");
    assert.equal(g.reason, "trajectory_gate_min_successes_invalid");
  }
});

test("denies when successes are outside the window", () => {
  const turns = [
    turn({ index: 1, role: "tool", outcome: "success", memoryIds: ["proc-deploy"] }),
    turn({ index: 99, role: "tool", outcome: "success", memoryIds: ["proc-deploy"] }),
  ];
  const g = evaluateTrajectoryGate(baseRequest({ turns, window: { fromIndex: 0, toIndex: 10 } }));
  assert.equal(g.decision, "deny");
  assert.deepEqual(g.evidenceTurnIndexes, [1]);
});

test("denies when turns are failures or user-role", () => {
  const turns = [
    turn({ index: 2, role: "tool", outcome: "failure", memoryIds: ["proc-deploy"] }),
    turn({ index: 3, role: "user", outcome: "success", memoryIds: ["proc-deploy"] }),
  ];
  const g = evaluateTrajectoryGate(baseRequest({ turns }));
  assert.equal(g.decision, "deny");
  assert.equal(g.reason, "trajectory_gate_insufficient_success_evidence");
});

test("denies when successes belong to another memory", () => {
  const turns = [turn({ index: 2, role: "tool", outcome: "success", memoryIds: ["proc-other"] })];
  assert.equal(evaluateTrajectoryGate(baseRequest({ turns })).decision, "deny");
});

test("allows with enough in-window successes and lists evidence", () => {
  const turns = [
    turn({ index: 1, role: "tool", outcome: "success", memoryIds: ["proc-deploy"] }),
    turn({ index: 4, role: "tool", outcome: "success", memoryIds: ["proc-deploy"] }),
    turn({ index: 5, role: "tool", outcome: "success", memoryIds: ["proc-deploy"] }),
  ];
  const g = evaluateTrajectoryGate(baseRequest({ turns }));
  assert.equal(g.decision, "allow");
  assert.equal(g.reason, "trajectory_gate_evidence_met");
  assert.deepEqual(g.evidenceTurnIndexes, [1, 4, 5]);
});

// ---- apply + rollback ------------------------------------------------------

function memoryStore<S>(initial: S): RollbackSnapshotStore<S> & { current: S; setCurrent(next: S): void } {
  let current = initial;
  return {
    get current() {
      return current;
    },
    setCurrent(next: S) {
      current = next;
    },
    async capture() {
      return current;
    },
    async restore(_id: string, snap: S) {
      current = snap;
    },
  };
}

test("denied gate never captures or applies", async () => {
  const store = memoryStore("v1");
  const gate = evaluateTrajectoryGate(baseRequest({ turns: [] }));
  let applied = false;
  const out = await applyGatedEdit(baseRequest({ turns: [] }), gate, store, async () => {
    applied = true;
  });
  assert.equal(out.applied, false);
  assert.equal(out.rolledBack, false);
  assert.equal(out.snapshot, null);
  assert.equal(applied, false);
  assert.equal(store.current, "v1");
});

test("applies after capture and records the snapshot", async () => {
  const store = memoryStore("v1");
  const turns = [turn({ index: 1, role: "tool", outcome: "success", memoryIds: ["proc-deploy"] })];
  const req = baseRequest({ turns, minSuccesses: 1 });
  const gate = evaluateTrajectoryGate(req);
  const out = await applyGatedEdit(req, gate, store, async (id) => {
    assert.equal(id, "proc-deploy");
    store.setCurrent("v2");
  });
  assert.equal(out.applied, true);
  assert.equal(out.rolledBack, false);
  assert.equal(out.snapshot, "v1");
  assert.equal(store.current, "v2");
});

test("rolls back when apply throws and reports the stable reason", async () => {
  const store = memoryStore("v1");
  const turns = [turn({ index: 1, role: "tool", outcome: "success", memoryIds: ["proc-deploy"] })];
  const req = baseRequest({ turns, minSuccesses: 1 });
  const gate = evaluateTrajectoryGate(req);
  const out = await applyGatedEdit(req, gate, store, async () => {
    store.setCurrent("corrupted");
    throw new Error("disk full");
  });
  assert.equal(out.applied, false);
  assert.equal(out.rolledBack, true);
  assert.equal(out.reason, "trajectory_gate_apply_failed");
  assert.equal(store.current, "v1");
});

test("a failed rollback reports both errors and keeps the snapshot", async () => {
  const applyError = new Error("disk full");
  const restoreError = new Error("disk still full");
  const store = memoryStore("v1");
  store.restore = async () => {
    throw restoreError;
  };
  const turns = [turn({ index: 1, role: "tool", outcome: "success", memoryIds: ["proc-deploy"] })];
  const req = baseRequest({ turns, minSuccesses: 1 });
  const out = await applyGatedEdit(req, evaluateTrajectoryGate(req), store, async () => {
    store.setCurrent("corrupted");
    throw applyError;
  });
  assert.deepEqual(out, {
    applied: false,
    rolledBack: false,
    snapshot: "v1",
    reason: "trajectory_gate_rollback_failed",
    applyError,
    restoreError,
  });
});

test("capture, apply and restore use one memory id even if the request changes", async () => {
  const turns = [turn({ index: 1, role: "tool", outcome: "success", memoryIds: ["proc-deploy"] })];
  const req = baseRequest({ turns, minSuccesses: 1 });
  const gate = evaluateTrajectoryGate(req);
  const ids: string[] = [];
  const store: RollbackSnapshotStore<string> = {
    async capture(id) {
      ids.push(id);
      req.memoryId = "proc-other";
      return "v1";
    },
    async restore(id) {
      ids.push(id);
    },
  };
  await applyGatedEdit(req, gate, store, async (id) => {
    ids.push(id);
    throw new Error("disk full");
  });
  assert.deepEqual(ids, ["proc-deploy", "proc-deploy", "proc-deploy"]);
});

test("an allow for one memory does not authorize an edit to another", async () => {
  const turns = [turn({ index: 1, role: "tool", outcome: "success", memoryIds: ["proc-deploy"] })];
  const req = baseRequest({ turns, minSuccesses: 1 });
  const gate = evaluateTrajectoryGate(req);
  assert.equal(gate.decision, "allow");
  req.memoryId = "proc-other";
  let applied = false;
  const out = await applyGatedEdit(req, gate, memoryStore("v1"), async () => {
    applied = true;
  });
  assert.equal(applied, false);
  assert.deepEqual(out, {
    applied: false,
    rolledBack: false,
    snapshot: null,
    reason: "trajectory_gate_target_mismatch",
  });
});

test("revertGatedEdit restores the snapshot", async () => {
  const store = memoryStore("v2");
  await revertGatedEdit("proc-deploy", "v1", store);
  assert.equal(store.current, "v1");
});

// ---- eval contamination boundary -------------------------------------------

const evalConfig: EvalBoundaryConfig = {
  evalNamespaces: [
    { namespace: "eval_swe-bench", familyPrefix: "eval_" },
    { namespace: "bench_mmlu" },
  ],
};

test("marks registered and prefix-family namespaces contaminated", () => {
  assert.equal(isContaminatedNamespace("eval_swe-bench", evalConfig), true);
  assert.equal(isContaminatedNamespace("eval_anything", evalConfig), true);
  assert.equal(isContaminatedNamespace("bench_mmlu", evalConfig), true);
  assert.equal(isContaminatedNamespace("ground_truth_x", evalConfig), true);
  assert.equal(isContaminatedNamespace("user_daily_notes", evalConfig), false);
});

test("excludes contaminated namespaces from recall and keeps clean ones", () => {
  const d = applyEvalBoundary(
    { namespaces: ["user_daily_notes", "eval_swe-bench", "bench_mmlu"] },
    evalConfig,
  );
  assert.deepEqual(d.allowed, ["user_daily_notes"]);
  assert.deepEqual(d.excluded, ["eval_swe-bench", "bench_mmlu"]);
  assert.equal(d.reasons.length, 2);
  assert.equal(d.reasons[0].reason, "eval_boundary_namespace_is_ground_truth");
});

test("harness requests reach their own registered fixtures", () => {
  const d = applyEvalBoundary(
    { namespaces: ["eval_swe-bench", "bench_mmlu"], isEvalHarnessRequest: true },
    evalConfig,
  );
  assert.deepEqual(d.excluded, []);
  assert.deepEqual(d.allowed, ["eval_swe-bench", "bench_mmlu"]);
});

test("harness requests do not reach unregistered eval namespaces", () => {
  const request = {
    namespaces: ["bench_mmlu", "eval_foreign", "ground_truth_x", "user_daily_notes"],
    isEvalHarnessRequest: true,
  };
  const d = applyEvalBoundary(request, evalConfig);
  assert.deepEqual(d.allowed, ["bench_mmlu", "user_daily_notes"]);
  assert.deepEqual(d.excluded, ["eval_foreign", "ground_truth_x"]);
  assert.equal(hasContaminationRisk(request, evalConfig), true);
});

test("compares namespaces in the normalized form that storage resolves", () => {
  const config: EvalBoundaryConfig = {
    evalNamespaces: [{ namespace: " caf\u00e9_set ", familyPrefix: " held_" }, { namespace: "blank", familyPrefix: " " }],
  };
  const namespaces = [" eval_x", "cafe\u0301_set", "\theld_a", " notes "];
  const recall = applyEvalBoundary({ namespaces }, config);
  assert.deepEqual(recall.excluded, ["eval_x", "caf\u00e9_set", "held_a"]);
  assert.deepEqual(recall.allowed, ["notes"]);
  const harness = applyEvalBoundary({ namespaces, isEvalHarnessRequest: true }, config);
  assert.deepEqual(harness.allowed, ["caf\u00e9_set", "notes"]);
});

test("flag off disables the boundary entirely", () => {
  const off: EvalBoundaryConfig = { enabled: false, evalNamespaces: evalConfig.evalNamespaces };
  const d = applyEvalBoundary({ namespaces: ["eval_swe-bench", "ground_truth_x"] }, off);
  assert.deepEqual(d.excluded, []);
  assert.deepEqual(d.allowed, ["eval_swe-bench", "ground_truth_x"]);
});

test("hasContaminationRisk summarizes the exclusion", () => {
  assert.equal(hasContaminationRisk({ namespaces: ["eval_x"] }, evalConfig), true);
  assert.equal(hasContaminationRisk({ namespaces: ["notes"] }, evalConfig), false);
});
