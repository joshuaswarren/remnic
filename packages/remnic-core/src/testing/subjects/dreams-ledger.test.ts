/**
 * Dreams-ledger maintenance subject for the scenario-matrix harness.
 *
 * Manual dry-runs are side-effect free by contract; every canonical lifecycle
 * row verifies that contract and that phase telemetry remains well formed.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runDreamsPhase, type DreamsPhase, type DreamsRunResultInternal } from "../../maintenance/dreams-ledger.js";
import { runWeeklyDreamMissingLinkSynthesis } from "../../maintenance/dream-weekly-synthesis.js";
import { runDreamTransitions } from "../../maintenance/dream-transitions.js";
import { StorageManager } from "../../storage.js";
import {
  type LifecycleSubject,
  runLifecycleMatrix,
} from "../lifecycle-matrix.js";

interface DreamsLedgerState {
  memoryDir: string;
  phase: DreamsPhase;
  before: string | null;
  result: DreamsRunResultInternal | null;
  weekly: { weekId: string; missingLinks: unknown[]; reportPath: string | null } | null;
}

const PHASES: readonly DreamsPhase[] = ["lightSleep", "rem", "deepSleep"];

const subject: LifecycleSubject<DreamsLedgerState> = {
  async setup(row): Promise<DreamsLedgerState> {
    const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-dreams-subject-"));
    const phase = PHASES[row.dimensions.flush === "compaction" ? 2 : 0] ?? "lightSleep";
    return { memoryDir, phase, before: null, result: null, weekly: null };
  },

  async exercise(state): Promise<void> {
    const ledgerPath = path.join(state.memoryDir, "state", "dreams-ledger.jsonl");
    try {
      state.before = await readFile(ledgerPath, "utf8");
    } catch {
      state.before = null;
    }
    state.result = await runDreamsPhase({
      memoryDir: state.memoryDir,
      phase: state.phase,
      dryRun: true,
    });
    // Every lifecycle replay must score the duplicate without persisting either proposal.
    const storage = new StorageManager(state.memoryDir);
    const proposal = { op: "new", category: "fact", content: "Daily test report." } as const;
    const preview = await runDreamTransitions(storage, [], [proposal, proposal], Date.now(), true);
    assert.equal(preview.metrics.accepted, 1);
    assert.equal(preview.metrics.redundant, 1);
    assert.deepEqual(preview.writtenIds, []);
    assert.deepEqual(await storage.readAllMemories(), []);
    // The coverage manifest also maps dream-weekly-synthesis.ts here: exercise
    // the real weekly pass on this memoryDir (no graph files -> empty result).
    state.weekly = await runWeeklyDreamMissingLinkSynthesis(state.memoryDir, {
      weekId: "2026-W03",
    });
  },

  async invariants(state): Promise<void> {
    assert.ok(state.result);
    assert.equal(state.result.phase, state.phase);
    assert.equal(typeof state.result.durationMs, "number");
    assert.equal(state.result.dryRun, true);
    const ledgerPath = path.join(state.memoryDir, "state", "dreams-ledger.jsonl");
    let after: string | null = null;
    try {
      after = await readFile(ledgerPath, "utf8");
    } catch {
      after = null;
    }
    assert.equal(after, state.before, "dry-run must not append a ledger entry");
    assert.ok(state.weekly);
    assert.equal(state.weekly.weekId, "2026-W03");
    assert.deepEqual(state.weekly.missingLinks, []);
  },

  async teardown(state): Promise<void> {
    await rm(state.memoryDir, { recursive: true, force: true });
  },
};

runLifecycleMatrix("dreams-ledger", subject);
