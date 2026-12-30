import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  benchFlagGateRecord,
  openclawBenchFlagGateRecord,
  remnicConfigFlagOn,
  remnicConfigRecordFromOpenclawConfig,
  resolveDefaultOffFlags,
  resolveDefaultOffFlagsFor,
  selectDefaultOffWorkItems,
} from "../packages/remnic-cli/src/bench-flag-gate.js";

describe("bench-flag-gate helpers", () => {
  it("remnicConfigFlagOn mirrors the core boolean-like contract", () => {
    const record = { flag: true, off: false };
    assert.equal(remnicConfigFlagOn(record, "flag"), true);
    assert.equal(remnicConfigFlagOn(record, "off"), false);
    assert.equal(remnicConfigFlagOn(record, "absent"), false);
    // Numeric booleans: core's coerceBooleanLike accepts 1/0.
    assert.equal(remnicConfigFlagOn({ flag: 1 }, "flag"), true);
    assert.equal(remnicConfigFlagOn({ flag: 0 }, "flag"), false);
    assert.equal(remnicConfigFlagOn({ flag: "on" }, "flag"), true);
    assert.equal(remnicConfigFlagOn({ flag: "0" }, "flag"), false);
    assert.throws(
      () => remnicConfigFlagOn({ flag: 2 }, "flag"),
      /must be a boolean when provided/,
    );
    assert.throws(
      () => remnicConfigFlagOn({ flag: "maybe" }, "flag"),
      /must be a boolean when provided/,
    );
  });

  it("benchFlagGateRecord resolves the selected config file like execution", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bench-flag-gate-"));
    try {
      const configPath = path.join(dir, "enabled.json");
      // Flat keys are fallbacks; the nested remnic block wins on conflicts —
      // the canonical core record, not a hand-rolled subset.
      writeFileSync(
        configPath,
        JSON.stringify({
          internalCoherenceBenchEnabled: false,
          remnic: { internalCoherenceBenchEnabled: true },
        }),
      );
      const record = benchFlagGateRecord(configPath);
      assert.equal(remnicConfigFlagOn(record, "internalCoherenceBenchEnabled"), true);
      // Explicitly selected but missing files fail by name, like execution.
      assert.throws(
        () => benchFlagGateRecord(path.join(dir, "missing.json")),
        /Remnic config file not found/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolveDefaultOffFlagsFor maps each declared gate exactly once", () => {
    const record = { enabled: true, disabled: false };
    const entries = [
      { meta: { defaultOffFlag: "enabled" } },
      { meta: { defaultOffFlag: "disabled" } },
      { meta: { defaultOffFlag: "absent" } },
      { meta: {} },
    ];
    assert.deepEqual(resolveDefaultOffFlagsFor(record, entries), {
      enabled: true,
      disabled: false,
      absent: false,
    });
  });

  it("resolveDefaultOffFlags carries only the selected gate for config-isolated profiles", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bench-selected-gate-"));
    try {
      const configPath = path.join(dir, "config.json");
      writeFileSync(
        configPath,
        JSON.stringify({ internalCoherenceBenchEnabled: true, unrelatedGate: "maybe" }),
      );
      const definition = { meta: { defaultOffFlag: "internalCoherenceBenchEnabled" } };

      assert.deepEqual(resolveDefaultOffFlags(configPath, definition, "baseline"), {
        internalCoherenceBenchEnabled: true,
      });
      assert.deepEqual(resolveDefaultOffFlags(configPath, definition, "local-lab"), {
        internalCoherenceBenchEnabled: true,
      });
      assert.equal(resolveDefaultOffFlags(configPath, definition, "real"), undefined);
      assert.equal(resolveDefaultOffFlags(configPath, definition, "openclaw-chain"), undefined);
      assert.equal(
        resolveDefaultOffFlags(path.join(dir, "missing.json"), { meta: {} }, "baseline"),
        undefined,
        "ungated benchmarks must not read the config at all",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("openclaw gate records come from the selected Remnic plugin entry", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bench-openclaw-gate-"));
    try {
      const configPath = path.join(dir, "openclaw.json");
      const raw = {
        plugins: {
          slots: { memory: "openclaw-remnic" },
          entries: {
            "openclaw-remnic": {
              config: { internalCoherenceBenchEnabled: true },
            },
          },
        },
      };
      writeFileSync(configPath, JSON.stringify(raw));

      assert.equal(remnicConfigFlagOn(remnicConfigRecordFromOpenclawConfig(raw), "internalCoherenceBenchEnabled"), true);
      assert.equal(remnicConfigFlagOn(openclawBenchFlagGateRecord(configPath), "internalCoherenceBenchEnabled"), true);

      const legacyRaw = {
        plugins: {
          slots: { memory: "openclaw-engram" },
          entries: {
            "openclaw-engram": {
              config: { internalCoherenceBenchEnabled: true },
            },
          },
        },
      };
      assert.equal(remnicConfigFlagOn(remnicConfigRecordFromOpenclawConfig(legacyRaw), "internalCoherenceBenchEnabled"), true);
      assert.deepEqual(remnicConfigRecordFromOpenclawConfig({
        plugins: {
          slots: { memory: "other-memory-plugin" },
          entries: raw.plugins.entries,
        },
      }), {});
      assert.deepEqual(remnicConfigRecordFromOpenclawConfig({
        plugins: {
          slots: { memory: "openclaw-remnic" },
          entries: { "openclaw-remnic": {} },
        },
      }), {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("selectDefaultOffWorkItems gates each profile with its own config record", () => {
    const entries = [
      { id: "ungated", runnerAvailable: true, meta: {} },
      { id: "gated", runnerAvailable: true, meta: { defaultOffFlag: "enabled" } },
      { id: "unavailable", runnerAvailable: false, meta: {} },
    ];

    const selection = selectDefaultOffWorkItems(
      entries,
      ["baseline", "real", "local-lab", "openclaw-chain"] as const,
      (runtimeProfile) => runtimeProfile === "local-lab" || runtimeProfile === "openclaw-chain" ? { enabled: true } : {},
    );

    assert.deepEqual(selection, {
      workItems: [
        { benchmarkId: "ungated", runtimeProfile: "baseline" },
        { benchmarkId: "ungated", runtimeProfile: "real" },
        { benchmarkId: "ungated", runtimeProfile: "local-lab" },
        { benchmarkId: "ungated", runtimeProfile: "openclaw-chain" },
        { benchmarkId: "gated", runtimeProfile: "local-lab" },
        { benchmarkId: "gated", runtimeProfile: "openclaw-chain" },
      ],
      profileErrors: [],
    });
  });

  it("selectDefaultOffWorkItems isolates a failed profile without dropping valid profiles", () => {
    const selection = selectDefaultOffWorkItems(
      [{ id: "ungated", runnerAvailable: true, meta: {} }],
      ["baseline", "openclaw-chain"] as const,
      (runtimeProfile) => {
        if (runtimeProfile === "openclaw-chain") throw new Error("missing OpenClaw config");
        return {};
      },
    );

    assert.deepEqual(selection, {
      workItems: [{ benchmarkId: "ungated", runtimeProfile: "baseline" }],
      profileErrors: [{ runtimeProfile: "openclaw-chain", message: "missing OpenClaw config" }],
    });
  });
});
