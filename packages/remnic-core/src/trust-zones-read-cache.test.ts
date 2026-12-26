import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { setJsonStoreReadTestHooks } from "./json-store.js";
import {
  __resetTrustZoneEntryCacheForTest,
  __setTrustZoneEntryCacheLimitForTest,
  __setTrustZoneEntryReadObserverForTest,
  __trustZoneEntryCacheSnapshotForTest,
} from "./trust-zone-entry-cache.js";
import {
  getTrustZoneStoreStatus,
  listTrustZoneRecords,
  recordTrustZoneRecord,
  searchTrustZoneRecords,
} from "./trust-zones.js";
import type { TrustZoneRecord } from "./trust-zones.js";

// Serialized: the entry cache and the read observer are process-global state.
const SERIAL = { concurrency: false } as const;

function seedRecord(id: string, summary: string, zone: "working" | "trusted" = "working"): TrustZoneRecord {
  return {
    schemaVersion: 1,
    recordId: id,
    zone,
    recordedAt: "2026-12-20T00:00:00.000Z",
    kind: "memory",
    summary,
    provenance: {
      sourceClass: "tool_output",
      observedAt: "2026-12-20T00:00:00.000Z",
      sourceId: `src-${id}`,
      evidenceHash: `hash-${id}`,
    },
  };
}

async function seededDir(recordCount: number): Promise<{ dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-tz-cache-"));
  for (let i = 0; i < recordCount; i++) {
    await recordTrustZoneRecord({
      memoryDir: dir,
      record: seedRecord(`rec-${String(i).padStart(4, "0")}`, `payment note ${i} about maru`),
    });
  }
  return { dir };
}

test("repeat zone reads reuse cached records without re-reading files", SERIAL, async () => {
  const { dir } = await seededDir(40);
  try {
    let reads = 0;
    const restore = __setTrustZoneEntryReadObserverForTest(() => {
      reads += 1;
    });
    try {
      const first = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
      assert.equal(first.total, 40);
      assert.equal(reads, 40, "cold walk reads each record once");

      // search + list share the same cached outcomes: zero file reads.
      const again = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
      assert.deepEqual(again.records, first.records);
      const found = await searchTrustZoneRecords({ memoryDir: dir, query: "payment maru", maxResults: 10 });
      assert.equal(found.length, 10);
      assert.equal(reads, 40, "warm walks must not re-read any record file");
    } finally {
      restore();
    }
  } finally {
    __resetTrustZoneEntryCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a rewritten record file is re-read; untouched files stay cached", SERIAL, async () => {
  const { dir } = await seededDir(10);
  try {
    let reads = 0;
    const restore = __setTrustZoneEntryReadObserverForTest(() => {
      reads += 1;
    });
    try {
      const before = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
      assert.equal(reads, 10);

      // Overwrite one record file with different content: only it re-reads.
      const target = before.records.find((entry) => entry.record.recordId === "rec-0003")!;
      await writeFile(target.filePath, JSON.stringify(seedRecord("rec-0003", "rewritten summary about maru"), null, 2));
      const after = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
      assert.equal(reads, 11, "only the changed file pays a read");
      const edited = after.records.find((entry) => entry.record.recordId === "rec-0003")!;
      assert.equal(edited.record.summary, "rewritten summary about maru");
    } finally {
      restore();
    }
  } finally {
    __resetTrustZoneEntryCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("new and deleted record files are honored on every walk", SERIAL, async () => {
  const { dir } = await seededDir(5);
  try {
    const first = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
    assert.equal(first.total, 5);

    await recordTrustZoneRecord({ memoryDir: dir, record: seedRecord("rec-9999", "fresh record about maru") });
    const second = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
    assert.equal(second.total, 6);
    assert.ok(second.records.some((entry) => entry.record.recordId === "rec-9999"));

    await rm(second.records[0].filePath);
    const third = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
    assert.equal(third.total, 5);
    assert.equal(third.records[0].filePath, second.records[1].filePath);
  } finally {
    __resetTrustZoneEntryCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("invalid records report the same error from the cache as from disk", SERIAL, async () => {
  const { dir } = await seededDir(3);
  try {
    // Write a malformed record alongside the good ones.
    const bad = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
    const dayDir = path.dirname(bad.records[0].filePath);
    await writeFile(path.join(dayDir, "broken.json"), JSON.stringify({ schemaVersion: 1, recordId: "x" }));

    const statusOptions = {
      memoryDir: dir,
      enabled: true,
      promotionEnabled: false,
      poisoningDefenseEnabled: false,
    };
    const first = await getTrustZoneStoreStatus(statusOptions);
    assert.equal(first.records.invalid, 1);

    let reads = 0;
    const restore = __setTrustZoneEntryReadObserverForTest(() => {
      reads += 1;
    });
    try {
      const again = await getTrustZoneStoreStatus(statusOptions);
      assert.deepEqual(
        again.invalidRecords,
        first.invalidRecords,
        "the cached invalid outcome serves the same path and error as the cold read"
      );
      assert.equal(reads, 0, "invalid outcomes are cached too — no re-read");
    } finally {
      restore();
    }
  } finally {
    __resetTrustZoneEntryCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a transient read failure is reported but never cached", SERIAL, async () => {
  const { dir } = await seededDir(10);
  try {
    let reads = 0;
    const restoreObserver = __setTrustZoneEntryReadObserverForTest(() => {
      reads += 1;
    });
    let failedOnce = false;
    setJsonStoreReadTestHooks({
      shouldReadJsonFile: () => {
        if (failedOnce) return true;
        failedOnce = true;
        return false;
      },
    });
    try {
      const first = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
      assert.equal(first.total, 9, "the failed file is reported invalid this walk");
      assert.equal(reads, 10);

      const second = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
      assert.equal(second.total, 10, "the next walk retries the read and recovers the record");
      assert.equal(reads, 11, "only the transiently-failed file is re-read");
    } finally {
      setJsonStoreReadTestHooks(null);
      restoreObserver();
    }
  } finally {
    __resetTrustZoneEntryCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("mutating a returned record cannot contaminate later cached reads", SERIAL, async () => {
  const { dir } = await seededDir(5);
  try {
    const first = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
    const target = first.records.find((entry) => entry.record.recordId === "rec-0001")!;

    assert.throws(() => {
      target.record.zone = "quarantine";
    }, TypeError);
    assert.throws(() => {
      target.record.tags = ["forged"];
    }, TypeError);

    const again = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
    const served = again.records.find((entry) => entry.record.recordId === "rec-0001")!;
    assert.equal(served.record.zone, "working");
    assert.equal(served.record.tags, undefined);
  } finally {
    __resetTrustZoneEntryCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("over-cap walks evict other-store entries first and re-read only the evicted files", SERIAL, async () => {
  const { dir: storeA } = await seededDir(4);
  const { dir: storeB } = await seededDir(3);
  const restoreLimit = __setTrustZoneEntryCacheLimitForTest(5);
  try {
    let reads = 0;
    const restoreReader = __setTrustZoneEntryReadObserverForTest(() => {
      reads += 1;
    });
    try {
      const aCold = await listTrustZoneRecords({ memoryDir: storeA, limit: 100 });
      assert.equal(aCold.total, 4);
      assert.equal(reads, 4);
      const aPaths = aCold.records.map((entry) => entry.filePath).sort();
      assert.deepEqual(
        __trustZoneEntryCacheSnapshotForTest().keys,
        aPaths,
        "a cold walk caches the store in walk order"
      );

      const bCold = await listTrustZoneRecords({ memoryDir: storeB, limit: 100 });
      assert.equal(bCold.total, 3);
      assert.equal(reads, 7);
      const bPaths = bCold.records.map((entry) => entry.filePath).sort();
      const afterB = __trustZoneEntryCacheSnapshotForTest();
      assert.equal(afterB.limit, 5);
      assert.deepEqual(
        afterB.keys,
        [...aPaths.slice(2), ...bPaths],
        "over the cap the other store's two least-recently-used entries go first; this walk's entries stay"
      );

      const bWarm = await listTrustZoneRecords({ memoryDir: storeB, limit: 100 });
      assert.equal(bWarm.total, 3);
      assert.equal(reads, 7, "a warm walk over its own cached entries reads nothing");

      const aWarm = await listTrustZoneRecords({ memoryDir: storeA, limit: 100 });
      assert.equal(aWarm.total, 4, "evicted entries never drop records from a walk's result");
      assert.equal(reads, 9, "only the two evicted A files are re-read");
      const afterA = __trustZoneEntryCacheSnapshotForTest();
      assert.deepEqual(
        afterA.keys,
        [bPaths[2], ...aPaths],
        "hits refreshed A to most-recently-used; the two least-recently-used B entries are evicted"
      );
      assert.ok(afterA.keys.length <= afterA.limit, "the cap holds after every walk");
    } finally {
      restoreReader();
    }
  } finally {
    restoreLimit();
    __resetTrustZoneEntryCacheForTest();
    await rm(storeA, { recursive: true, force: true });
    await rm(storeB, { recursive: true, force: true });
  }
});

test("a store larger than the cap stays bounded and re-reads only the evicted files", SERIAL, async () => {
  const { dir } = await seededDir(8);
  const restoreLimit = __setTrustZoneEntryCacheLimitForTest(5);
  try {
    let reads = 0;
    const restoreReader = __setTrustZoneEntryReadObserverForTest(() => {
      reads += 1;
    });
    try {
      const cold = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
      assert.equal(cold.total, 8, "every record is returned no matter the cache bound");
      assert.equal(reads, 8);
      const paths = cold.records.map((entry) => entry.filePath).sort();
      const afterCold = __trustZoneEntryCacheSnapshotForTest();
      assert.ok(afterCold.keys.length <= afterCold.limit, "a cold walk over a big store is capped");
      assert.deepEqual(afterCold.keys, paths.slice(3), "the five most recently walked files stay cached");

      const warm = await listTrustZoneRecords({ memoryDir: dir, limit: 100 });
      assert.equal(warm.total, 8);
      assert.equal(reads, 11, "the warm walk re-reads only the three evicted files");
      assert.deepEqual(
        __trustZoneEntryCacheSnapshotForTest().keys,
        paths.slice(3),
        "the same five live files survive a warm walk"
      );
    } finally {
      restoreReader();
    }
  } finally {
    restoreLimit();
    __resetTrustZoneEntryCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("entry cache bound defaults to 4096 and the limit seam restores it", SERIAL, async () => {
  const snapshot = __trustZoneEntryCacheSnapshotForTest();
  assert.equal(snapshot.limit, 4096, "the production bound is 4096 live entries");
  assert.deepEqual(snapshot.keys, [], "the reset seam leaves the cache empty");
});
