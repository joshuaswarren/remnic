import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  benchFlagGateRecord,
  defaultOffFlagGate,
  remnicConfigFlagOn,
  resolveDefaultOffFlagsFor,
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
        JSON.stringify({ flag: false, remnic: { internalCoherenceBenchEnabled: true } }),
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

  it("defaultOffFlagGate and resolveDefaultOffFlagsFor agree per entry", () => {
    const record = { enabled: true, disabled: false };
    const entries = [
      { meta: { defaultOffFlag: "enabled" } },
      { meta: { defaultOffFlag: "disabled" } },
      { meta: { defaultOffFlag: "absent" } },
      { meta: {} },
    ];
    const gate = defaultOffFlagGate(record);
    const flags = resolveDefaultOffFlagsFor(record, entries);
    for (const entry of entries) {
      assert.equal(
        gate(entry),
        !entry.meta.defaultOffFlag || flags[entry.meta.defaultOffFlag!] === true,
      );
    }
    assert.deepEqual(flags, { enabled: true, disabled: false, absent: false });
  });
});
