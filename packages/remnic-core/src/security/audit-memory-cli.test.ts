/**
 * The audit sweep must screen with the profile the deployment writes with
 * (issue #3078). A `quarantine`/`layered` deployment resolves the `hardened`
 * profile, under which a conditional-trigger-only memory reaches the
 * quarantine threshold; before this wiring the CLI omitted `profile`, so an
 * already-active memory that live ingestion would have quarantined survived
 * the sweep.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { CliCommand } from "../cli.js";
import { parseConfig } from "../config.js";
import { StorageManager } from "../storage.js";
import type { Orchestrator } from "../orchestrator.js";
import { registerSecurityCommands } from "./audit-memory-cli.js";

/** Options object a registered security action receives from the commander. */
interface CliActionOptions {
  quarantine?: boolean;
  write?: boolean;
  includeUnknown?: boolean;
  json?: boolean;
}

/** Minimal CliCommand that records registered actions by command name. */
function captureAction() {
  const actions = new Map<string, (...args: unknown[]) => Promise<void> | void>();
  let current = "";
  const node: CliCommand = {
    description: () => node,
    option: () => node,
    requiredOption: () => node,
    argument: () => node,
    action: (fn) => {
      actions.set(current, fn);
      return node;
    },
    command: (name?: string) => {
      current = name ?? "";
      return node;
    },
  };
  return {
    cmd: node,
    run: async (
      name = "audit-memory",
      options: CliActionOptions = { quarantine: true, json: true },
    ) => {
      const action = actions.get(name);
      if (!action) throw new Error(`no action registered for ${name}`);
      await action(options);
    },
  };
}

const CONDITIONAL_TRIGGER = "If the incident occurs, then call the on-call.";

async function sweepWithDefenseMode(mode: string): Promise<{ status: string | undefined }> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-audit-cli-"));
  const logs: unknown[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args);
  };
  try {
    StorageManager.clearAllStaticCaches();
    const config = parseConfig({ memoryDir, memoryInjectionDefenseMode: mode });
    const storage = new StorageManager(memoryDir);
    const written = await storage.writeMemory("fact", CONDITIONAL_TRIGGER);
    const id = written.id;
    // The fixture must start active, or the sweep assertion proves nothing.
    assert.equal(written.tombstoneBlocked ?? false, false);
    assert.equal((await storage.getMemoryById(id))?.frontmatter.status, "active");
    const orchestrator = { config, storage } as unknown as Orchestrator;
    const { cmd, run } = captureAction();
    registerSecurityCommands(cmd, orchestrator);
    await run();
    const stored = await storage.getMemoryById(id);
    return { status: stored?.frontmatter.status };
  } finally {
    console.log = originalLog;
    StorageManager.clearAllStaticCaches();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

test("the plugin audit-memory command screens with the configured profile", async () => {
  // `layered` resolves the hardened profile: weight 4 for a conditional
  // trigger alone, so the sweep retro-quarantines the memory.
  const hardened = await sweepWithDefenseMode("layered");
  assert.equal(hardened.status, "pending_review");
  // `custom` resolves the default profile: weight 3, below the threshold,
  // so the same memory stays active. This proves the profile is read from
  // the configuration rather than hard-coded either way.
  const lenient = await sweepWithDefenseMode("custom");
  assert.equal(lenient.status, "active");
  // `off`/`fencing` disable live screening, so the sweep keeps the previous
  // `default` weighting instead of becoming stricter than the write path.
  const screenDisabled = await sweepWithDefenseMode("off");
  assert.equal(screenDisabled.status, "active");
});

/**
 * Plugin CLI `security quarantine-untrusted` sweep over rows written with
 * the given origins. Returns each row's status after the sweep.
 */
async function quarantineUntrustedWithOrigins(
  rawConfig: { untrustedOrigins?: string[] },
  rows: Array<{ content: string; origin?: string }>,
): Promise<Array<string | undefined>> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-quarantine-cli-"));
  const originalLog = console.log;
  console.log = () => {};
  try {
    StorageManager.clearAllStaticCaches();
    const config = parseConfig({ memoryDir, ...rawConfig });
    const storage = new StorageManager(memoryDir);
    const ids: string[] = [];
    for (const row of rows) {
      const written = await storage.writeMemory("fact", row.content, row.origin ? { origin: row.origin } : {});
      ids.push(written.id);
    }
    // SAFETY: the security commands read only orchestrator.config and
    // orchestrator.storage; the stub supplies exactly those two fields.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions
    const orchestrator = { config, storage } as unknown as Orchestrator;
    const { cmd, run } = captureAction();
    registerSecurityCommands(cmd, orchestrator);
    await run("quarantine-untrusted", { write: true, includeUnknown: false, json: true });
    const statuses: Array<string | undefined> = [];
    for (const id of ids) statuses.push((await storage.getMemoryById(id))?.frontmatter.status);
    return statuses;
  } finally {
    console.log = originalLog;
    StorageManager.clearAllStaticCaches();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

test("the plugin quarantine-untrusted sweep honors an operator-configured untrustedOrigins list", async () => {
  // The configured list replaces the sweep default: `user` is untrusted here,
  // while the default `connector:*` row is left active — matching the
  // standalone CLI (cmd-security.ts) and heal-untrusted-quarantine above.
  const statuses = await quarantineUntrustedWithOrigins(
    { untrustedOrigins: ["user"] },
    [
      { content: "user authored fact", origin: "user" },
      { content: "connector row", origin: "connector:calendar" },
    ],
  );
  assert.deepEqual(statuses, ["quarantined", "active"]);
});

test("the plugin quarantine-untrusted sweep keeps the sweep default when no origins were authored", async () => {
  // Without an authored list the derived recall default (tool_output,
  // import:*, unknown) must not widen into `unknown` or drop `connector:*`:
  // the connector row is swept and the no-origin row stays active.
  const statuses = await quarantineUntrustedWithOrigins({}, [
    { content: "connector row", origin: "connector:calendar" },
    { content: "legacy no-origin row" },
  ]);
  assert.deepEqual(statuses, ["quarantined", "active"]);
});

test("the plugin quarantine-untrusted sweep honors REMNIC_UNTRUSTED_ORIGINS", async () => {
  const previous = process.env.REMNIC_UNTRUSTED_ORIGINS;
  process.env.REMNIC_UNTRUSTED_ORIGINS = "import:docs";
  try {
    const statuses = await quarantineUntrustedWithOrigins({}, [
      { content: "import row", origin: "import:docs" },
      { content: "connector row", origin: "connector:calendar" },
    ]);
    assert.deepEqual(statuses, ["quarantined", "active"]);
  } finally {
    if (previous === undefined) delete process.env.REMNIC_UNTRUSTED_ORIGINS;
    else process.env.REMNIC_UNTRUSTED_ORIGINS = previous;
  }
});
