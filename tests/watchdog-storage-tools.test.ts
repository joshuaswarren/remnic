import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { StorageManager } from "@remnic/core/storage";
import {
  runStandingWatchdogScan,
  upsertStandingWatchdogRuleForStorage,
} from "@remnic/core/watchdog";
import { bindIdentityContinuityStore } from "../packages/remnic-core/src/storage/identity-continuity-store.js";
import { registerTools } from "../src/tools.ts";

interface WatchdogToolParams {
  namespace?: string;
  id?: string;
  kind?: string;
  target?: string;
  maxAgeHours?: number;
  note?: string;
  status?: string;
}

type RegisteredTool = {
  name: string;
  execute(
    toolCallId: string,
    params: WatchdogToolParams,
  ): Promise<{ content: Array<{ type: string; text: string }>; details: undefined }>;
};

function toolText(result: { content: Array<{ type: string; text: string }> }): string {
  return result.content.map((c) => c.text).join("\n");
}

test("standing watchdog register persists under identity/ alongside the loops file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-watchdog-store-"));
  try {
    const storage = new StorageManager(dir);
    const store = bindIdentityContinuityStore(storage);

    assert.equal(await store.readStandingWatchdog(), null);
    assert.deepEqual(await store.readStandingWatchdogRegister(), []);

    const saved = await store.upsertStandingWatchdogRule({
      id: "dossier-ledger",
      kind: "mtime",
      target: "state/dossier-ledger.md",
      maxAgeHours: 24,
      note: "Dossiers vs workbook",
    });
    assert.equal(saved.id, "dossier-ledger");

    const registerPath = path.join(dir, "identity", "standing-watchdog.md");
    const raw = await readFile(registerPath, "utf8");
    assert.match(raw, /## dossier-ledger/);
    assert.match(raw, /kind: mtime/);

    const [parsed] = await store.readStandingWatchdogRegister();
    assert.equal(parsed.note, "Dossiers vs workbook");
    assert.equal(parsed.maxAgeHours, 24);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runStandingWatchdogScan reports an overdue file and rolls growth baselines", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-watchdog-scan-"));
  try {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();

    // A stale target (mtime 48h ago) and a stalled growth ledger.
    await mkdir(path.join(dir, "state"), { recursive: true });
    const stalePath = path.join(dir, "state", "old.md");
    const ledgerPath = path.join(dir, "state", "ledger.jsonl");
    const stale = new Date(Date.now() - 48 * 3600_000);
    await writeFile(stalePath, "old\n");
    await writeFile(ledgerPath, "a\nb\n");
    await utimes(stalePath, stale, stale);
    await utimes(ledgerPath, stale, stale);

    await upsertStandingWatchdogRuleForStorage(storage, {
      id: "old-file",
      kind: "mtime",
      target: "state/old.md",
      maxAgeHours: 24,
    });
    await upsertStandingWatchdogRuleForStorage(storage, {
      id: "ledger",
      kind: "growth",
      target: "state/ledger.jsonl",
      maxAgeHours: 24,
    });

    // First scan seeds the growth baseline — no stalled finding yet, but the
    // mtime rule fires because the target's mtime is outside the window.
    const first = await runStandingWatchdogScan(storage);
    assert.deepEqual(
      first.findings.map((f) => [f.ruleId, f.reason]),
      [["old-file", "mtime-overdue"]],
    );

    const store = bindIdentityContinuityStore(storage);
    const [ledgerRule] = (await store.readStandingWatchdogRegister()).filter(
      (r) => r.id === "ledger",
    );
    assert.equal(ledgerRule.lastCount, 2);
    assert.ok(ledgerRule.lastCountAt);

    // Aging the baseline past the window with no new rows yields a stall.
    const agedBaseline = new Date(Date.now() - 48 * 3600_000).toISOString();
    await store.updateStandingWatchdogBaseline("ledger", 2, agedBaseline);
    const second = await runStandingWatchdogScan(storage);
    assert.deepEqual(
      second.findings.map((f) => [f.ruleId, f.reason]).sort(),
      [
        ["ledger", "growth-stalled"],
        ["old-file", "mtime-overdue"],
      ],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function buildToolHarness(dir: string, storage: StorageManager, enabled: boolean) {
  const tools = new Map<string, RegisteredTool>();
  const api = {
    registerTool(spec: RegisteredTool) {
      tools.set(spec.name, spec);
    },
  };
  const orchestrator = {
    config: {
      defaultNamespace: "default",
      workspaceDir: dir,
      contextCompressionActionsEnabled: false,
      feedbackEnabled: false,
      negativeExamplesEnabled: false,
      conversationIndexEnabled: false,
      sharedContextEnabled: false,
      compoundingEnabled: false,
      continuityIncidentLoggingEnabled: true,
      identityContinuityEnabled: enabled,
    },
    qmd: { search: async () => [], searchGlobal: async () => [] },
    lastRecall: { get: () => null, getMostRecent: () => null },
    storage,
    getStorageForNamespace: async () => storage,
    summarizer: { runHourly: async () => {} },
    transcript: { listSessionKeys: async () => [] },
    sharedContext: null,
    compounding: null,
    recordMemoryFeedback: async () => {},
    recordNotUsefulMemories: async () => {},
    requestQmdMaintenanceForTool: () => {},
    appendMemoryActionEvent: async () => true,
  };
  // SAFETY: the harness stubs only the api.registerTool / orchestrator members the watchdog tools call.
  registerTools(api as never, orchestrator as never);
  return tools;
}

test("watchdog tools register rules, scan findings, and honor the config gate", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-watchdog-tools-"));
  try {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    await mkdir(path.join(dir, "state"), { recursive: true });
    const stalePath = path.join(dir, "state", "old.md");
    const stale = new Date(Date.now() - 72 * 3600_000);
    await writeFile(stalePath, "old\n");
    await utimes(stalePath, stale, stale);

    const tools = buildToolHarness(dir, storage, true);
    const upsert = tools.get("watchdog_rule_upsert");
    const scan = tools.get("watchdog_scan");
    assert.ok(upsert);
    assert.ok(scan);

    const saved = toolText(
      await upsert.execute("t1", {
        id: "old-file",
        kind: "mtime",
        target: "state/old.md",
        maxAgeHours: 24,
      }),
    );
    assert.match(saved, /Watchdog rule saved/);
    assert.match(saved, /id: old-file/);

    const scanned = toolText(await scan.execute("t2", {}));
    assert.match(scanned, /1 overdue/);
    assert.match(scanned, /mtime-overdue/);
    assert.match(scanned, /old-file/);

    // Disabled gate: both tools refuse with a typed message, no file IO.
    const gated = buildToolHarness(dir, storage, false);
    assert.match(
      toolText(await gated.get("watchdog_rule_upsert")!.execute("t3", {
        id: "x",
        kind: "mtime",
        target: "y.md",
        maxAgeHours: 1,
      })),
      /disabled/i,
    );
    assert.match(toolText(await gated.get("watchdog_scan")!.execute("t4", {})), /disabled/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
