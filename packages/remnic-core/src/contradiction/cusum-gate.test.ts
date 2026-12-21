import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CUSUM_INITIAL,
  cusumGateStatePath,
  cusumObserve,
  readCusumGateEntries,
  withCusumGateLock,
  writeCusumGateEntries,
} from "./cusum-gate.js";
import { setJsonStoreReadTestHooks } from "../json-store.js";

const TUNING = { baselineAlpha: 0.5, slack: 0.3, alarm: 0.6 };

test("a single strong observation alarms; a marginal one only accumulates", () => {
  const strong = cusumObserve(CUSUM_INITIAL, 0.9, TUNING);
  assert.equal(strong.alarmed, true);
  assert.equal(strong.next.s, 0, "alarm resets the accumulator");

  const marginal = cusumObserve(CUSUM_INITIAL, 0.55, TUNING);
  assert.equal(marginal.alarmed, false);
  assert.ok(marginal.next.s > 0 && marginal.next.s < TUNING.alarm);
});

test("persistent shifts reliably alarm while the frozen baseline cannot drift upward", () => {
  // Three consecutive 0.55 observations: 0.25, 0.5, then 0.75 >= 0.6 alarm.
  let acc = CUSUM_INITIAL;
  assert.equal(cusumObserve(acc, 0.55, TUNING).alarmed, false);
  acc = cusumObserve(acc, 0.55, TUNING).next;
  acc = cusumObserve(acc, 0.55, TUNING).next;
  const third = cusumObserve(acc, 0.55, TUNING);
  assert.equal(third.alarmed, true);
  assert.equal(third.next.baseline, 0, "baseline never learned from the out-of-control run");
});

test("the baseline learns only from in-control observations", () => {
  // A low observation keeps S at zero, so the baseline EMA absorbs it.
  const learned = cusumObserve(CUSUM_INITIAL, 0.1, TUNING);
  assert.equal(learned.next.s, 0);
  assert.ok(learned.next.baseline > 0, "baseline moved toward the observation");

  // The same low observation while S > 0 decays S but must NOT lift the
  // baseline — that is the frozen-baseline property.
  const mid = { baseline: 0, s: 0.5 };
  const decayed = cusumObserve(mid, 0.1, TUNING);
  assert.equal(decayed.next.baseline, 0, "frozen while s > 0");
  assert.ok(decayed.next.s < mid.s);
});

test("in-control observations decay a partial accumulation back to zero", () => {
  const partial = { baseline: 0, s: 0.5 };
  const first = cusumObserve(partial, 0, TUNING);
  assert.equal(first.next.s, 0.2);
  const second = cusumObserve(first.next, 0, TUNING);
  assert.equal(second.next.s, 0);
});

test("gate state round-trips through the state file; malformed state reads cold", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-cusum-gate-"));
  try {
    const file = cusumGateStatePath(dir, "test-gate");
    assert.equal(file, path.join(dir, "state", "test-gate.json"));
    assert.deepEqual(await readCusumGateEntries(file), { ok: true, entries: [] });

    await writeCusumGateEntries(
      file,
      [
        { key: "entity:alice", baseline: 0.2, s: 0.4, observedAt: "2026-01-01T00:00:00.000Z" },
        { key: "entity:zero", baseline: 0, s: 0, observedAt: "2026-01-01T00:00:00.000Z" },
      ],
      "2026-01-01T00:00:00.000Z",
    );
    const loaded = await readCusumGateEntries(file);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.ok && loaded.entries.length, 1, "pure-zero entries carry no signal and are dropped");
    assert.equal(loaded.ok && loaded.entries[0]?.key, "entity:alice");
    assert.equal(loaded.ok && loaded.entries[0]?.s, 0.4);

    await writeFile(file, "{ not json", "utf-8");
    const malformed = await readCusumGateEntries(file);
    assert.equal(malformed.ok, true, "malformed state reads cold");
    assert.deepEqual(malformed.ok && malformed.entries, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a transient read failure on an existing file is a distinct error, not cold state", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-cusum-readfail-"));
  try {
    const file = cusumGateStatePath(dir, "readfail-gate");
    assert.equal(
      await writeCusumGateEntries(
        file,
        [{ key: "entity:alice", baseline: 0.2, s: 0.4, observedAt: "2026-01-01T00:00:00.000Z" }],
        "2026-01-01T00:00:00.000Z",
      ),
      true,
    );
    // EACCES-style failure: not a parse error, so the caller must not
    // replace the unread snapshot with only its own entity.
    setJsonStoreReadTestHooks({ shouldReadJsonFile: (p) => p !== file });
    try {
      const result = await readCusumGateEntries(file);
      assert.equal(result.ok, false, "a transient read error must not read as empty");
      assert.ok(result.ok === false && result.error instanceof Error);
    } finally {
      setJsonStoreReadTestHooks(null);
    }
    const after = await readCusumGateEntries(file);
    assert.equal(after.ok && after.entries[0]?.key, "entity:alice", "the unread file survived");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the per-file lock serializes concurrent read-modify-write cycles", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-cusum-lock-"));
  try {
    const file = cusumGateStatePath(dir, "lock-gate");
    const stamp = "2026-01-01T00:00:00.000Z";
    // Both cycles read the same (empty) snapshot and each appends one key:
    // without serialization the last write erases the other key.
    const cycle = async (key: string) => {
      await withCusumGateLock(file, async () => {
        const read = await readCusumGateEntries(file);
        assert.equal(read.ok, true);
        const entries = read.ok ? [...read.entries] : [];
        entries.push({ key, baseline: 0.1, s: 0.2, observedAt: stamp });
        await writeCusumGateEntries(file, entries, stamp);
      });
    };
    await Promise.all([cycle("entity:a"), cycle("entity:b")]);
    const loaded = await readCusumGateEntries(file);
    assert.equal(loaded.ok && loaded.entries.length, 2, "both concurrent observations survive");
    assert.deepEqual(
      loaded.ok && loaded.entries.map((e) => e.key).sort(),
      ["entity:a", "entity:b"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a non-finite observation carries no signal and never poisons the accumulator", () => {
  const warm = { baseline: 0.4, s: 0.25 };
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const step = cusumObserve(warm, bad, TUNING);
    assert.deepEqual(step.next, warm, `observation ${bad} leaves the accumulator unchanged`);
    assert.equal(step.alarmed, false);
  }
  // A NaN mid-excursion cannot corrupt S; the next finite observation resumes cleanly.
  const after = cusumObserve(cusumObserve(warm, Number.NaN, TUNING).next, 0.9, TUNING);
  assert.ok(Number.isFinite(after.next.s));
});

test("the entry cap drops keys deterministically under equal timestamps", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-cusum-cap-"));
  try {
    const file = cusumGateStatePath(dir, "cap-gate");
    const stamp = "2026-01-01T00:00:00.000Z";
    const entries = Array.from({ length: 1001 }, (_, i) => ({
      key: `entity:${String(i).padStart(4, "0")}`, baseline: 0.1, s: 0.2, observedAt: stamp,
    }));
    assert.equal(await writeCusumGateEntries(file, entries, stamp), true);
    const first = await readCusumGateEntries(file);
    assert.equal(first.ok, true);
    assert.equal(await writeCusumGateEntries(file, [...entries].reverse(), stamp), true);
    const second = await readCusumGateEntries(file);
    assert.equal(second.ok, true);
    assert.equal(first.ok && first.entries.length, 1000);
    assert.deepEqual(second.ok && second.entries, first.ok && first.entries, "input order must not change which key the cap drops");
    assert.equal(first.ok && first.entries.every((e) => e.key !== "entity:1000"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
