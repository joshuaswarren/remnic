import assert from "node:assert/strict";
import { mkdtemp, stat, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  applyCommitmentLedgerLifecycle,
  recordCommitmentLedgerEntry,
  type CommitmentLedgerEntry,
} from "./commitment-ledger.js";

function makeEntry(overrides: Partial<CommitmentLedgerEntry> = {}): CommitmentLedgerEntry {
  return {
    schemaVersion: 1,
    entryId: "commitment-1",
    recordedAt: "2026-01-01T00:00:00.000Z",
    sessionKey: "session-1",
    source: "manual",
    kind: "promise",
    state: "fulfilled",
    scope: "test",
    summary: "ship the thing",
    stateChangedAt: "2026-01-01T00:00:00.000Z",
    resolvedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("commitment ledger lifecycle rejects invalid decayDays without deleting entries", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-commitment-decay-"));
  try {
    const filePath = await recordCommitmentLedgerEntry({
      memoryDir,
      entry: makeEntry(),
    });

    for (const decayDays of [-1, 0, 1.5, Number.NaN, Infinity]) {
      await assert.rejects(
        () =>
          applyCommitmentLedgerLifecycle({
            memoryDir,
            enabled: true,
            decayDays,
            now: "2026-01-02T00:00:00.000Z",
          }),
        /decayDays must be an integer greater than or equal to 1/,
        `invalid decayDays ${String(decayDays)} should throw`,
      );
      await assert.doesNotReject(() => stat(filePath));
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("commitment ledger lifecycle still deletes resolved entries past positive decayDays", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-commitment-decay-"));
  try {
    const filePath = await recordCommitmentLedgerEntry({
      memoryDir,
      entry: makeEntry(),
    });

    const result = await applyCommitmentLedgerLifecycle({
      memoryDir,
      enabled: true,
      decayDays: 1,
      now: "2026-01-03T00:00:00.000Z",
    });

    assert.equal(result.deletedResolved.length, 1);
    assert.equal(result.deletedResolved[0]?.entryId, "commitment-1");
    await assert.rejects(() => stat(filePath), /ENOENT/);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("commitment ledger lifecycle with deletesEnabled false expires overdue entries but unlinks nothing", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-commitment-no-delete-"));
  try {
    const decayedPath = await recordCommitmentLedgerEntry({ memoryDir, entry: makeEntry() });
    const overduePath = await recordCommitmentLedgerEntry({
      memoryDir,
      entry: makeEntry({
        entryId: "commitment-overdue",
        state: "open",
        dueAt: "2026-01-01T12:00:00.000Z",
        resolvedAt: undefined,
      }),
    });
    const now = "2026-02-01T00:00:00.000Z";

    const kept = await applyCommitmentLedgerLifecycle({
      memoryDir,
      enabled: true,
      deletesEnabled: false,
      decayDays: 1,
      now,
    });
    assert.equal(kept.deletedResolved.length, 0);
    assert.deepEqual(kept.transitionedToExpired.map((entry) => entry.entryId), ["commitment-overdue"]);
    await assert.doesNotReject(() => stat(decayedPath));
    await assert.doesNotReject(() => stat(overduePath));

    // The default still runs the decay delete; the entry that just expired has not decayed yet.
    const deleted = await applyCommitmentLedgerLifecycle({ memoryDir, enabled: true, decayDays: 1, now });
    assert.deepEqual(deleted.deletedResolved.map((entry) => entry.entryId), ["commitment-1"]);
    await assert.rejects(() => stat(decayedPath), /ENOENT/);
    await assert.doesNotReject(() => stat(overduePath));
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
