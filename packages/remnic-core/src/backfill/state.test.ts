import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BACKFILL_STATE_VERSION,
  backfillStatePath,
  emptyBackfillState,
  loadBackfillState,
  saveBackfillState,
} from "./state.js";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-backfill-state-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("loadBackfillState returns empty state when no state file exists", async () => {
  await withDir(async (memoryDir) => {
    const loaded = await loadBackfillState(memoryDir);
    assert.deepEqual(loaded.state, emptyBackfillState());
    assert.equal(loaded.warning, undefined);
  });
});

test("saveBackfillState persists under <memoryDir>/state/backfill/state.json", async () => {
  await withDir(async (memoryDir) => {
    const state = emptyBackfillState();
    state.importedSessions.claude = { "s-1": "2026-01-01T00:00:00.000Z" };
    state.turnFingerprints.push("0123456789abcdef");
    state.recallBaselines["qhash"] = {
      recordedAt: "2026-01-01T00:00:00.000Z",
      hits: 1,
      total: 12,
      byLanguage: { en: { hits: 1, total: 6 } },
    };
    const savedPath = await saveBackfillState(memoryDir, state);
    assert.equal(savedPath, backfillStatePath(memoryDir));
    assert.equal(new URL(`file://${savedPath}`).pathname, savedPath);

    const raw = await readFile(savedPath, "utf8");
    assert.match(raw, /"version": 1/);

    const loaded = await loadBackfillState(memoryDir);
    assert.deepEqual(loaded.state, state);
  });
});

test("loadBackfillState tolerates a corrupt or foreign-version state file", async () => {
  await withDir(async (memoryDir) => {
    const statePath = backfillStatePath(memoryDir);
    await mkdir(path.dirname(statePath), { recursive: true });
    await writeFile(statePath, "{not json", "utf8");
    const corrupt = await loadBackfillState(memoryDir);
    assert.deepEqual(corrupt.state, emptyBackfillState());
    assert.match(corrupt.warning ?? "", /unreadable backfill state/);

    await writeFile(statePath, JSON.stringify({ version: 99 }), "utf8");
    const foreign = await loadBackfillState(memoryDir);
    assert.deepEqual(foreign.state, emptyBackfillState());
    assert.match(foreign.warning ?? "", /invalid backfill state/);
  });
});

test("loadBackfillState fills defaults for a partial state file", async () => {
  await withDir(async (memoryDir) => {
    const statePath = backfillStatePath(memoryDir);
    await mkdir(path.dirname(statePath), { recursive: true });
    await writeFile(statePath, JSON.stringify({ version: BACKFILL_STATE_VERSION }), "utf8");
    const loaded = await loadBackfillState(memoryDir);
    assert.deepEqual(loaded.state, emptyBackfillState());
  });
});
