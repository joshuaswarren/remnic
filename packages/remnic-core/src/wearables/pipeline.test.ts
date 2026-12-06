import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import type { ExtractionResult } from "../types.js";
import { hashTranscriptBody, parseDayTranscript } from "./day-store.js";
import { saveCorrectionsFile } from "./corrections.js";
import type { WearableMemoryWriter } from "./memory-gen.js";
import { sealedWriteToLegacyArgs } from "../write-envelope.js";
import {
  dateInTimezone,
  resolveSyncDates,
  syncWearableSource,
  type WearableSyncDeps,
} from "./pipeline.js";
import { loadSyncState } from "./sync-state.js";
import type {
  WearableConversation,
  WearableSourceConnector,
  WearableSourceSettings,
  WearablesConfig,
} from "./types.js";
import { defaultWearableSourceSettings, defaultWearablesConfig } from "./config.js";

const NOW = new Date("2026-06-11T03:00:00.000Z");

function settings(overrides: Partial<WearableSourceSettings> = {}): WearableSourceSettings {
  return { ...defaultWearableSourceSettings(), enabled: true, ...overrides };
}

function config(overrides: Partial<WearablesConfig> = {}): WearablesConfig {
  return {
    ...defaultWearablesConfig(),
    enabled: true,
    timezone: "UTC",
    // Pinned off so per-stage tests stay focused; defaults are covered
    // in config.test.ts and the dedicated digest test below.
    digestEnabled: false,
    offTheRecordEnabled: false,
    ...overrides,
  };
}

function makeConversation(
  id: string,
  date: string,
  texts: Array<{ speaker: string; text: string; isWearer?: boolean }>,
): WearableConversation {
  return {
    id,
    source: "testsource",
    title: `Conversation ${id}`,
    startIso: `${date}T15:00:00.000Z`,
    endIso: `${date}T15:30:00.000Z`,
    segments: texts.map((entry) => ({
      speakerKey: entry.speaker,
      speakerName: entry.speaker,
      isWearer: entry.isWearer,
      text: entry.text,
    })),
  };
}

function fakeConnector(
  byDate: Record<string, WearableConversation[]>,
  nativeMemories: Array<{ id: string; content: string }> = [],
): WearableSourceConnector & { fetchCount: number } {
  const connector = {
    id: "testsource",
    displayName: "Test Source",
    fetchCount: 0,
    async verifyAuth() {
      return { ok: true };
    },
    async fetchConversations(opts: { date: string }) {
      connector.fetchCount += 1;
      return {
        conversations: byDate[opts.date] ?? [],
        nextCursor: null,
      };
    },
    async fetchNativeMemories() {
      return { memories: nativeMemories, nextCursor: null };
    },
  };
  return connector;
}

interface DayWrite {
  source: string;
  date: string;
  serialized: string;
}

function makeDeps(memoryDir: string): {
  deps: WearableSyncDeps;
  written: DayWrite[];
  reindexes: { count: number };
  memoryWrites: Array<{ category: string; content: string; options: Record<string, unknown> }>;
} {
  const written: DayWrite[] = [];
  const reindexes = { count: 0 };
  const memoryWrites: Array<{ category: string; content: string; options: Record<string, unknown> }> = [];
  const files = new Map<string, string>();
  const writer: WearableMemoryWriter = {
    // Production mapper keeps the legacy-shaped recorder faithful (§21).
    writeSealedMemory: (envelope, extras) => {
      const { category, content, options } = sealedWriteToLegacyArgs(envelope, extras as Record<string, unknown>);
      memoryWrites.push({ category, content, options });
      return Promise.resolve({ id: `mem-${memoryWrites.length}`, tombstoneBlocked: false });
    },
    async hasFactContentHash() {
      return false;
    },
  };
  const deps: WearableSyncDeps = {
    memoryDir,
    async readDayContentHash(sourceId, date) {
      const raw = files.get(`${sourceId}/${date}`);
      if (raw === undefined) return null;
      return parseDayTranscript(raw)?.meta.contentHash ?? null;
    },
    async writeDayTranscript(sourceId, date, serialized) {
      files.set(`${sourceId}/${date}`, serialized);
      written.push({ source: sourceId, date, serialized });
    },
    async afterWrites() {
      reindexes.count += 1;
    },
    memoryGen: {
      extract: async (): Promise<ExtractionResult> => ({
        facts: [
          {
            category: "fact",
            content: "The launch moved to September twelfth per the planning chat.",
            confidence: 0.9,
            tags: [],
          },
        ],
        profileUpdates: [],
        entities: [],
        questions: [],
      }),
      writer,
    },
    now: () => NOW,
  };
  return { deps, written, reindexes, memoryWrites };
}

test("dateInTimezone formats correctly across timezones", () => {
  const instant = new Date("2026-06-11T03:00:00.000Z");
  assert.equal(dateInTimezone(instant, "UTC"), "2026-06-11");
  // 03:00 UTC is still the previous day in Chicago (UTC-5 in June).
  assert.equal(dateInTimezone(instant, "America/Chicago"), "2026-06-10");
});

test("resolveSyncDates validates input and builds lookback windows", () => {
  assert.deepEqual(resolveSyncDates({ date: "2026-06-01" }, "UTC", NOW), ["2026-06-01"]);
  assert.deepEqual(resolveSyncDates({}, "UTC", NOW), ["2026-06-10", "2026-06-11"]);
  assert.deepEqual(resolveSyncDates({ days: 1 }, "UTC", NOW), ["2026-06-11"]);
  assert.throws(() => resolveSyncDates({ date: "junk" }, "UTC", NOW), /invalid date/);
  assert.throws(() => resolveSyncDates({ days: 0 }, "UTC", NOW), /invalid days/);
  assert.throws(() => resolveSyncDates({ days: 9000 }, "UTC", NOW), /invalid days/);
});

test("sync windows walk back by local calendar days across DST transitions", () => {
  // 2026-03-09T07:30Z is 00:30 PDT on Mar 9, just after spring-forward
  // (Mar 8). Fixed 24h subtraction would land on Mar 7 and skip Mar 8.
  const springForward = new Date("2026-03-09T07:30:00.000Z");
  assert.deepEqual(
    resolveSyncDates({ days: 3 }, "America/Los_Angeles", springForward),
    ["2026-03-07", "2026-03-08", "2026-03-09"],
  );
});

test("a fact-write failure warns and retries instead of aborting the sync", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const byDate = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "A durable fact about the new vendor agreement emerged." },
          { speaker: "Speaker 2", text: "The vendor agreement now covers support through next year." },
        ]),
      ],
    };
    const { deps, memoryWrites } = makeDeps(memoryDir);
    assert.ok(deps.memoryGen);
    const healthyWrite = deps.memoryGen.writer.writeSealedMemory;
    deps.memoryGen.writer.writeSealedMemory = async (_envelope, _extras) => {
      throw new Error("storage write exploded");
    };
    const first = await syncWearableSource(fakeConnector(byDate), settings(), config(), { days: 1 }, deps);
    assert.equal(first.transcriptsWritten.length, 1, "transcript still stored");
    assert.ok(
      first.warnings.some((warning) => warning.includes("memory pass failed")),
      `expected memory-pass warning, got: ${first.warnings.join(" | ")}`,
    );
    const state1 = await loadSyncState(memoryDir);
    assert.equal(
      state1.sources.testsource.memoryDayHashes?.["2026-06-11"],
      undefined,
      "no completion record for a failed pass",
    );

    deps.memoryGen.writer.writeSealedMemory = healthyWrite;
    const second = await syncWearableSource(fakeConnector(byDate), settings(), config(), { days: 1 }, deps);
    assert.equal(second.memoriesCreated, 1, "retried on the next sync");
    assert.equal(memoryWrites.length, 1);
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("end-to-end sync: cleans, redacts, corrects, stores, extracts, reindexes, records state", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    await saveCorrectionsFile(memoryDir, [{ match: "remnick", replace: "Remnic" }]);
    const connector = fakeConnector({
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "Um, I I told remnick my card is 4111 1111 1111 1111." },
          { speaker: "Speaker 2", text: "Got it, noted for the project plan we discussed." },
          { speaker: "Speaker 2", text: "zzzzzzzzzz" },
        ]),
      ],
    });
    const { deps, written, reindexes, memoryWrites } = makeDeps(memoryDir);
    const summary = await syncWearableSource(
      connector,
      settings({ memoryMode: "review" }),
      config(),
      { days: 1 },
      deps,
    );

    assert.equal(summary.conversations, 1);
    assert.equal(summary.segmentsKept, 2);
    assert.equal(summary.segmentsDropped, 1);
    assert.equal(summary.redactions, 1);
    assert.equal(summary.correctionsApplied, 1);
    assert.deepEqual(summary.transcriptsWritten, ["2026-06-11"]);
    assert.equal(reindexes.count, 1);

    assert.equal(written.length, 1);
    const parsed = parseDayTranscript(written[0].serialized);
    assert.ok(parsed);
    assert.match(parsed.body, /I told Remnic my card is \[redacted\]\./);
    assert.ok(!parsed.body.includes("4111"), "card number must not be stored");
    assert.ok(!parsed.body.includes("Um,"), "fillers are stripped");
    assert.ok(!parsed.body.includes("I I "), "stutters are collapsed");

    assert.equal(summary.memoriesCreated, 1);
    assert.equal(memoryWrites[0].options.status, "pending_review");

    const state = await loadSyncState(memoryDir);
    assert.equal(state.sources.testsource.lastDateSynced, "2026-06-11");
    assert.equal(
      state.sources.testsource.dayHashes["2026-06-11"],
      hashTranscriptBody(parsed.body),
    );
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("unchanged days skip rewrite, reindex, and re-extraction; forceMemories re-extracts", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const byDate = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "We agreed the offsite happens in Austin this October." },
          { speaker: "Speaker 2", text: "Austin in October works for the whole team I think." },
        ]),
      ],
    };
    const { deps, written, reindexes, memoryWrites } = makeDeps(memoryDir);
    const run = () =>
      syncWearableSource(fakeConnector(byDate), settings(), config(), { days: 1 }, deps);

    const first = await run();
    assert.equal(first.transcriptsWritten.length, 1);
    assert.equal(first.memoriesCreated, 1);

    const second = await run();
    assert.equal(second.transcriptsWritten.length, 0, "unchanged day must not rewrite");
    assert.equal(second.memoriesCreated, 0, "unchanged day must not re-extract");
    assert.equal(written.length, 1);
    assert.equal(reindexes.count, 1);

    const third = await syncWearableSource(
      fakeConnector(byDate),
      settings(),
      config(),
      { days: 1, forceMemories: true },
      deps,
    );
    assert.equal(third.memoriesCreated, 1, "forceMemories re-runs extraction");
    assert.equal(memoryWrites.length, 2);
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("#1645: a tombstone-blocked wearable write propagates to summary.memoriesBlocked, not created", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const byDate = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "The warehouse relocated to Newark this quarter." },
          { speaker: "Speaker 2", text: "Newark makes sense for the logistics team." },
        ]),
      ],
    };
    const { deps, reindexes } = makeDeps(memoryDir);
    assert.ok(deps.memoryGen, "memory-gen deps wired");
    // Force every extraction write to be tombstone-blocked (#1579): the
    // write lands pending_review with no active copy.
    deps.memoryGen.writer.writeSealedMemory = async (_envelope, _extras) => ({
      id: "blocked-mem-1",
      tombstoneBlocked: true,
      blockedBy: "tomb-1",
    });
    const summary = await syncWearableSource(
      fakeConnector(byDate),
      settings(),
      config(),
      { days: 1 },
      deps,
    );
    assert.equal(summary.memoriesCreated, 0, "blocked write is not counted as created");
    assert.equal(summary.memoriesBlocked, 1, "blocked write propagates to the summary");
    assert.equal(
      reindexes.count,
      1,
      "blocked write still flushes the index (a pending_review row landed on disk)",
    );
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a deleted day file is recreated even when sync state remembers its hash", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const byDate = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "A conversation worth keeping on disk for sure." },
          { speaker: "Speaker 2", text: "Agreed, this transcript should survive resyncs." },
        ]),
      ],
    };
    const { deps, written } = makeDeps(memoryDir);
    const filesRef = deps as unknown as { readDayContentHash: WearableSyncDeps["readDayContentHash"] };
    await syncWearableSource(fakeConnector(byDate), settings(), config(), { days: 1 }, deps);
    assert.equal(written.length, 1);

    // Simulate the day file being deleted while sync state still
    // remembers its hash — the file is authoritative, so the next sync
    // must rewrite it (Cursor review on PR #1458).
    filesRef.readDayContentHash = async () => null;
    const summary = await syncWearableSource(
      fakeConnector(byDate),
      settings(),
      config(),
      { days: 1 },
      deps,
    );
    assert.deepEqual(summary.transcriptsWritten, ["2026-06-11"]);
    assert.equal(written.length, 2);
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("memoryMode wanting extraction without an engine warns instead of failing", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const { deps } = makeDeps(memoryDir);
    deps.memoryGen = null;
    const summary = await syncWearableSource(
      fakeConnector({
        "2026-06-11": [
          makeConversation("c1", "2026-06-11", [
            { speaker: "user", isWearer: true, text: "A real conversation about the quarterly numbers happened." },
            { speaker: "Speaker 2", text: "Yes the numbers looked strong across all three regions." },
          ]),
        ],
      }),
      settings(),
      config(),
      { days: 1 },
      deps,
    );
    assert.equal(summary.transcriptsWritten.length, 1, "transcripts still sync");
    assert.equal(summary.memoriesCreated, 0);
    assert.ok(summary.warnings.some((warning) => warning.includes("no extraction engine")));
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("native memories import once and are tracked across syncs", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const native = [{ id: "nat-1", content: "User volunteers at the food bank monthly." }];
    const { deps, memoryWrites } = makeDeps(memoryDir);
    const run = () =>
      syncWearableSource(
        fakeConnector({}, native),
        settings({ importNativeMemories: "review" }),
        config(),
        { days: 1 },
        deps,
      );
    const first = await run();
    assert.equal(first.nativeMemoriesImported, 1);
    assert.equal(memoryWrites.length, 1);
    assert.equal(memoryWrites[0].options.status, "pending_review");

    const second = await run();
    assert.equal(second.nativeMemoriesImported, 0, "already-imported ids skip");
    assert.equal(memoryWrites.length, 1);
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a native-memory import failure warns and lets the sync complete", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const byDate = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "A durable fact about the new vendor agreement emerged." },
          { speaker: "Speaker 2", text: "The vendor agreement now covers support through next year." },
        ]),
      ],
    };
    const { deps } = makeDeps(memoryDir);
    const connector = fakeConnector(byDate);
    connector.fetchNativeMemories = async () => {
      throw new Error("provider rejected the scope grant");
    };
    const run = await syncWearableSource(
      connector,
      settings({ importNativeMemories: "review" }),
      config(),
      { days: 1 },
      deps,
    );
    assert.equal(run.transcriptsWritten.length, 1, "transcript still stored");
    assert.ok(
      run.warnings.some((warning) => warning.includes("native-memory import failed")),
      `expected native-import warning, got: ${run.warnings.join(" | ")}`,
    );
    const state = await loadSyncState(memoryDir);
    assert.equal(
      state.sources.testsource.lastDateSynced,
      "2026-06-11",
      "watermark still advances past a failed native import",
    );
    assert.ok(state.sources.testsource.dayHashes?.["2026-06-11"]);

    // Caller cancellation still propagates: an aborted fetch must not be
    // converted into a completed sync with a stale-but-successful state.
    const abortingConnector = fakeConnector(byDate);
    abortingConnector.fetchNativeMemories = async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    };
    await assert.rejects(
      syncWearableSource(abortingConnector, settings({ importNativeMemories: "review" }), config(), { days: 1 }, deps),
    );
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

for (const stage of ["conversations", "native memories"]) {
  test(`a cancelled ${stage} fetch indexes writes and invalidates sibling memory passes`, async () => {
    const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
    try {
      const date = "2026-06-10";
      const { deps, written, reindexes } = makeDeps(memoryDir);
      const connector = fakeConnector({
        [date]: [
          makeConversation("c1", date, [
            { speaker: "user", text: "The launch moved to September twelfth per the planning chat." },
          ]),
        ],
      });
      const otherDate = "2026-06-11";
      const sibling = {
        ...fakeConnector({
          [date]: [makeConversation("s1", date, [{ speaker: "user", text: "A sibling transcript." }])],
          [otherDate]: [makeConversation("s2", otherDate, [{ speaker: "user", text: "An unrelated transcript." }])],
        }),
        id: "sibling",
      };
      await syncWearableSource(sibling, settings({ memoryMode: "review" }), config(), { days: 2 }, deps);
      const before = (await loadSyncState(memoryDir)).sources.sibling;
      assert.ok(before.memoryDayHashes?.[date]);
      assert.ok(before.memoryDayHashes?.[otherDate]);
      const previousIndexes = reindexes.count;
      const controller = new AbortController();
      const abortFetch = async (): Promise<never> => {
        const other = { ...fakeConnector({}), id: "other" };
        await syncWearableSource(other, settings({ memoryMode: "off" }), config(), { date: otherDate }, deps);
        controller.abort();
        throw new Error("provider decoder could not read the cancelled response");
      };
      if (stage === "conversations") {
        const fetchConversations = connector.fetchConversations;
        connector.fetchConversations = async (opts) =>
          opts.date === date ? fetchConversations(opts) : abortFetch();
      } else {
        connector.fetchNativeMemories = async () => abortFetch();
      }
      await assert.rejects(
        syncWearableSource(
          connector,
          settings({ importNativeMemories: "review" }),
          config(),
          { days: 2, signal: controller.signal },
          deps,
        ),
        { name: "AbortError" },
      );
      assert.deepEqual(written.filter((entry) => entry.source === connector.id).map((entry) => entry.date), [date]);
      assert.equal(reindexes.count, previousIndexes + 1);
      const { sources } = await loadSyncState(memoryDir);
      assert.equal(sources.testsource, undefined);
      assert.equal(sources.other.lastDateSynced, otherDate);
      assert.deepEqual(sources.sibling, {
        ...before,
        memoryDayHashes: { [otherDate]: before.memoryDayHashes[otherDate] },
      });
    } finally {
      rmSync(memoryDir, { recursive: true, force: true });
    }
  });
}

test("a cancelled sync retries a failed memory pass without advancing its watermark", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const date = "2026-06-10";
    const { deps } = makeDeps(memoryDir);
    const connector = fakeConnector({
      [date]: [
        makeConversation("c1", date, [
          { speaker: "user", isWearer: true, text: "The launch moved to September twelfth per the planning chat." },
          { speaker: "Speaker 2", text: "We updated the project schedule after the supplier confirmed the date." },
        ]),
      ],
    });
    const review = settings({ memoryMode: "review", importNativeMemories: "review" });
    await syncWearableSource(connector, review, config(), { date }, deps);
    const before = (await loadSyncState(memoryDir)).sources.testsource;
    assert.ok(before.memoryDayHashes?.[date]);

    assert.ok(deps.memoryGen);
    const extract = deps.memoryGen.extract;
    deps.memoryGen.extract = async () => {
      throw new Error("extraction unavailable");
    };
    const controller = new AbortController();
    const fetchNativeMemories = connector.fetchNativeMemories;
    connector.fetchNativeMemories = async () => {
      controller.abort();
      throw controller.signal.reason;
    };
    deps.now = () => new Date("2026-06-12T03:00:00.000Z");
    await assert.rejects(
      syncWearableSource(connector, review, config(), { date, forceMemories: true, signal: controller.signal }, deps),
      { name: "AbortError" },
    );

    assert.deepEqual((await loadSyncState(memoryDir)).sources.testsource, { ...before, memoryDayHashes: {} });
    connector.fetchNativeMemories = fetchNativeMemories;
    deps.memoryGen.extract = extract;
    const retry = await syncWearableSource(connector, review, config(), { date }, deps);
    assert.deepEqual(retry.transcriptsWritten, []);
    assert.equal(retry.memoriesCreated, 1);
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a single failed native-memory write keeps the rest of the page", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const native = [
      { id: "nat-1", content: "User volunteers at the food bank monthly." },
      { id: "nat-2", content: "User prefers the window seat on evening flights." },
      { id: "nat-3", content: "User rotates the car tires every spring." },
    ];
    const { deps, memoryWrites } = makeDeps(memoryDir);
    assert.ok(deps.memoryGen);
    const healthyWrite = deps.memoryGen.writer.writeSealedMemory;
    deps.memoryGen.writer.writeSealedMemory = async (envelope, extras) => {
      const { content } = sealedWriteToLegacyArgs(envelope, extras);
      if (String(content).includes("window seat")) throw new Error("storage exploded mid-page");
      return healthyWrite(envelope, extras);
    };
    const connector = fakeConnector({}, native);
    const first = await syncWearableSource(
      connector,
      settings({ importNativeMemories: "review" }),
      config(),
      { days: 1 },
      deps,
    );
    assert.equal(first.nativeMemoriesImported, 2, "items around the failure still count");
    assert.ok(
      first.warnings.some((warning) => warning.includes("nat-2 failed to import")),
      `expected per-item warning, got: ${first.warnings.join(" | ")}`,
    );
    assert.equal(memoryWrites.length, 2);
    const state = await loadSyncState(memoryDir);
    const importedIds = state.sources.testsource.importedNativeMemoryIds ?? [];
    assert.ok(importedIds.includes("nat-1") && importedIds.includes("nat-3"));
    assert.ok(!importedIds.includes("nat-2"), "failed item retries on the next sync");

    // Next sync: healthy writer, nat-2 imports, nothing duplicates.
    deps.memoryGen.writer.writeSealedMemory = healthyWrite;
    const second = await syncWearableSource(
      connector,
      settings({ importNativeMemories: "review" }),
      config(),
      { days: 1 },
      deps,
    );
    assert.equal(second.nativeMemoriesImported, 1, "only the failed item re-imports");
    assert.equal(memoryWrites.length, 3);
    const state2 = await loadSyncState(memoryDir);
    const ids2 = state2.sources.testsource.importedNativeMemoryIds ?? [];
    assert.ok(ids2.includes("nat-2"));
    assert.equal(new Set(ids2).size, ids2.length, "no duplicate ids");
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a failed memory pass retries on the next sync even when the day is unchanged", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const byDate = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "An important decision about the vendor contract was made." },
          { speaker: "Speaker 2", text: "Yes, the vendor contract terms were finalized this afternoon." },
        ]),
      ],
    };
    const { deps, memoryWrites } = makeDeps(memoryDir);
    const healthyExtract = deps.memoryGen?.extract;
    assert.ok(deps.memoryGen && healthyExtract);

    // First sync: transcript stores, but the extraction engine fails.
    deps.memoryGen.extract = async () => {
      throw new Error("provider outage");
    };
    const first = await syncWearableSource(fakeConnector(byDate), settings(), config(), { days: 1 }, deps);
    assert.equal(first.transcriptsWritten.length, 1);
    assert.equal(first.memoriesCreated, 0);
    assert.ok(first.warnings.some((warning) => warning.includes("extraction failed")));

    // Second sync: day unchanged, engine healthy — the memory pass must
    // re-run instead of being frozen out by the unchanged-day skip.
    deps.memoryGen.extract = healthyExtract;
    const second = await syncWearableSource(fakeConnector(byDate), settings(), config(), { days: 1 }, deps);
    assert.equal(second.transcriptsWritten.length, 0, "transcript unchanged");
    assert.equal(second.memoriesCreated, 1, "memory pass retried");
    assert.equal(memoryWrites.length, 1);

    // Third sync: completion recorded — no further re-extraction.
    const third = await syncWearableSource(fakeConnector(byDate), settings(), config(), { days: 1 }, deps);
    assert.equal(third.memoriesCreated, 0);
    assert.equal(memoryWrites.length, 1);
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a stale completion record cannot mask a failed pass on a recreated day file", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const byDate = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "Decisions about the annual offsite were finalized today." },
          { speaker: "Speaker 2", text: "The offsite plan is locked for the first week of October." },
        ]),
      ],
    };
    const { deps, memoryWrites } = makeDeps(memoryDir);
    const healthyExtract = deps.memoryGen?.extract;
    assert.ok(deps.memoryGen && healthyExtract);

    // Sync 1: clean pass — completion recorded for body hash H.
    await syncWearableSource(fakeConnector(byDate), settings(), config(), { days: 1 }, deps);
    assert.equal(memoryWrites.length, 1);

    // Sync 2: the day file was deleted (changed=true on recreate) and
    // the engine fails — the old completion record for the SAME body
    // hash must be cleared, not carried forward.
    const readBackup = deps.readDayContentHash;
    deps.readDayContentHash = async () => null;
    deps.memoryGen.extract = async () => {
      throw new Error("engine outage");
    };
    const second = await syncWearableSource(fakeConnector(byDate), settings(), config(), { days: 1 }, deps);
    assert.ok(second.warnings.some((warning) => warning.includes("extraction failed")));
    deps.readDayContentHash = readBackup;

    // Sync 3: unchanged file, healthy engine — extraction must re-run.
    deps.memoryGen.extract = healthyExtract;
    const third = await syncWearableSource(fakeConnector(byDate), settings(), config(), { days: 1 }, deps);
    assert.equal(third.transcriptsWritten.length, 0, "file unchanged");
    assert.equal(third.memoriesCreated, 1, "failed pass retried despite stale record");
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("an all-elided day replaces an existing transcript but never creates one from nothing", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const { deps, written } = makeDeps(memoryDir);
    const normalDay = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "Recorded thoughts about the quarterly planning session." },
          { speaker: "Speaker 2", text: "The planning session covered hiring and the budget." },
        ]),
      ],
    };
    await syncWearableSource(fakeConnector(normalDay), settings(), config(), { days: 1 }, deps);
    assert.equal(written.length, 1);

    // Same day re-fetched, but the provider's data was re-processed
    // into pure ASR garbage — cleanup drops every segment, so the
    // stored transcript must be replaced with an explicit empty-day
    // file rather than lingering with stale content.
    const garbageDay = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "zzzzzzzzzzzz" },
          { speaker: "Speaker 2", text: "############" },
        ]),
      ],
    };
    const second = await syncWearableSource(fakeConnector(garbageDay), settings(), config(), { days: 1 }, deps);
    assert.equal(second.transcriptsWritten.length, 1, "replacement written");
    const replaced = written[written.length - 1].serialized;
    assert.match(replaced, /No storable conversation content/);
    assert.ok(!replaced.includes("quarterly planning"), "old content gone");

    // The same all-garbage day with no stored file writes nothing.
    const { deps: freshDeps, written: freshWritten } = makeDeps(
      mkdtempSync(path.join(tmpdir(), "remnic-pipeline-fresh-")),
    );
    await syncWearableSource(fakeConnector(garbageDay), settings(), config(), { days: 1 }, freshDeps);
    assert.equal(freshWritten.length, 0);
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("zero provider conversations never clobber an existing transcript", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const { deps, written } = makeDeps(memoryDir);
    const byDate = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "A transcript that must survive provider hiccups intact." },
          { speaker: "Speaker 2", text: "Provider outages should never erase stored history." },
        ]),
      ],
    };
    await syncWearableSource(fakeConnector(byDate), settings(), config(), { days: 1 }, deps);
    assert.equal(written.length, 1);

    // Provider hiccup: empty result for a day we have on disk.
    const summary = await syncWearableSource(fakeConnector({}), settings(), config(), { days: 1 }, deps);
    assert.equal(summary.transcriptsWritten.length, 0);
    assert.equal(written.length, 1, "stored transcript untouched");
    assert.ok(
      summary.warnings.some((warning) => warning.includes("leaving it in place")),
      `expected stale-transcript warning, got: ${summary.warnings.join(" | ")}`,
    );
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("looping pagination cursors stop with a partial marker and keep warning", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const conversation = makeConversation("c1", "2026-06-11", [
      { speaker: "user", isWearer: true, text: "First chunk of a very long recorded day of conversations." },
      { speaker: "Speaker 2", text: "Indeed, the recordings just keep going on and on today." },
    ]);
    // A connector whose cursor loops forever (pathological) — cycle
    // detection must stop it; no page-count cap truncates real data.
    const endlessConnector = {
      id: "testsource",
      displayName: "Test Source",
      async verifyAuth() {
        return { ok: true };
      },
      async fetchConversations(opts: { cursor?: string | null }) {
        return {
          conversations: opts.cursor ? [] : [conversation],
          nextCursor: "more",
        };
      },
    };
    const { deps, written } = makeDeps(memoryDir);
    const first = await syncWearableSource(endlessConnector, settings(), config(), { days: 1 }, deps);
    assert.ok(first.warnings.some((warning) => warning.includes("repeated cursor")));
    assert.equal(written.length, 1);
    assert.match(written[0].serialized, /pagination safety cap reached/);

    // Identical second sync: file unchanged (no rewrite), warning persists.
    const second = await syncWearableSource(endlessConnector, settings(), config(), { days: 1 }, deps);
    assert.equal(second.transcriptsWritten.length, 0);
    assert.ok(second.warnings.some((warning) => warning.includes("repeated cursor")));
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("looping providers that re-serve rows never duplicate conversations", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const conversation = makeConversation("c1", "2026-06-11", [
      { speaker: "user", isWearer: true, text: "A conversation the provider keeps re-serving on every page." },
      { speaker: "Speaker 2", text: "The looping pagination should still store this exactly once." },
    ]);
    // Pathological: every page returns the SAME row and loops the cursor.
    const reServingConnector = {
      id: "testsource",
      displayName: "Test Source",
      async verifyAuth() {
        return { ok: true };
      },
      async fetchConversations() {
        return { conversations: [conversation], nextCursor: "loop" };
      },
    };
    const { deps, written } = makeDeps(memoryDir);
    const summary = await syncWearableSource(
      reServingConnector,
      settings(),
      config(),
      { days: 1 },
      deps,
    );
    assert.equal(summary.conversations, 1, "re-served rows collapse by conversation id");
    assert.ok(summary.warnings.some((warning) => warning.includes("repeated cursor")));
    assert.equal(written.length, 1);
    const occurrences = written[0].serialized.split("conversation c1").length - 1;
    assert.equal(occurrences, 1, "day file stores the conversation exactly once");
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("long provider days paginate fully — no page-count truncation", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    // 60 pages (beyond the old 50-page cap), each with one conversation.
    const PAGES = 60;
    const longDayConnector = {
      id: "testsource",
      displayName: "Test Source",
      async verifyAuth() {
        return { ok: true };
      },
      async fetchConversations(opts: { cursor?: string | null }) {
        const page = opts.cursor ? Number(opts.cursor) : 0;
        return {
          conversations: [
            makeConversation(`c${page + 1}`, "2026-06-11", [
              { speaker: "user", isWearer: true, text: `Recorded conversation segment number ${page + 1} from the long day.` },
              { speaker: "Speaker 2", text: "Acknowledged, that part of the day was captured as well." },
            ]),
          ],
          nextCursor: page + 1 < PAGES ? String(page + 1) : null,
        };
      },
    };
    const { deps } = makeDeps(memoryDir);
    const summary = await syncWearableSource(
      longDayConnector,
      settings(),
      config(),
      { days: 1 },
      deps,
    );
    assert.equal(summary.conversations, PAGES, "every page's conversation synced");
    assert.equal(
      summary.warnings.filter(
        (warning) =>
          warning.includes("stopped paginating") || warning.includes("repeated cursor"),
      ).length,
      0,
      "a real long day is never truncated or warned",
    );
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a judge outage does not re-run the memory pass forever", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const byDate = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "The vendor contract was renewed for another year today." },
          { speaker: "Speaker 2", text: "Renewal confirmed, the paperwork went through this afternoon." },
        ]),
      ],
    };
    const { deps, memoryWrites } = makeDeps(memoryDir);
    assert.ok(deps.memoryGen);
    let extractCalls = 0;
    const baseExtract = deps.memoryGen.extract;
    deps.memoryGen.extract = async (turns) => {
      extractCalls += 1;
      return baseExtract(turns);
    };
    deps.memoryGen.judgeFacts = async () => {
      throw new Error("judge backend down");
    };

    const first = await syncWearableSource(
      fakeConnector(byDate),
      settings({ memoryMode: "smart" }),
      config(),
      { days: 1 },
      deps,
    );
    assert.ok(first.warnings.some((warning) => warning.includes("judge unavailable")));
    assert.equal(first.memoriesCreated, 1, "degraded pass still writes");
    const callsAfterFirst = extractCalls;

    // Unchanged day, judge still down: the degraded-but-complete pass
    // must have recorded completion — no re-extraction.
    const second = await syncWearableSource(
      fakeConnector(byDate),
      settings({ memoryMode: "smart" }),
      config(),
      { days: 1 },
      deps,
    );
    assert.equal(extractCalls, callsAfterFirst, "no repeat extraction for an unchanged day");
    assert.equal(second.memoriesCreated, 0);
    assert.equal(memoryWrites.length, 1);
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("smart mode: another device's stored day transcript corroborates borderline facts", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const byDate = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "We are moving the launch to September twelfth after the vendor call." },
          { speaker: "Speaker 2", text: "September twelfth works for everyone on the vendor side too." },
        ]),
      ],
    };
    const { deps, memoryWrites } = makeDeps(memoryDir);
    assert.ok(deps.memoryGen);
    // Borderline extraction: 0.75 * 0.8 = 0.6 — review band unless corroborated.
    deps.memoryGen.extract = async () => ({
      facts: [
        {
          category: "fact",
          content: "The launch moved to September twelfth after the vendor call.",
          confidence: 0.75,
          tags: [],
        },
      ],
      profileUpdates: [],
      entities: [],
      questions: [],
    });
    // A second device already stored a transcript covering the same day.
    deps.readOtherSourceDayBodies = async (date, excludeSource) => {
      assert.equal(date, "2026-06-11");
      assert.equal(excludeSource, "testsource");
      return new Map([
        ["bee", "They said the launch moves to September twelfth right after that vendor call wrapped."],
      ]);
    };
    deps.listSupportMemories = async () => [];

    const summary = await syncWearableSource(
      fakeConnector(byDate),
      settings({ memoryMode: "smart" }),
      config(),
      { days: 1 },
      deps,
    );
    assert.equal(summary.memoriesCreated, 1);
    assert.equal(memoryWrites[0].options.status, "active", "corroboration lifts review -> active");
    const attrs = memoryWrites[0].options.structuredAttributes as Record<string, string>;
    assert.equal(attrs.corroboratedBySources, "bee");
    assert.equal(attrs.trustDecision, "auto-approved");
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("smart native import never uses day-scoped cross-source corroboration", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const { deps, memoryWrites } = makeDeps(memoryDir);
    assert.ok(deps.memoryGen);
    let dayBodiesRequested = 0;
    deps.readOtherSourceDayBodies = async () => {
      dayBodiesRequested += 1;
      return new Map([["bee", "the launch moves to september twelfth after that vendor call"]]);
    };
    deps.listSupportMemories = async () => [
      { id: "fact-9", content: "User volunteers at the food bank every month with the team." },
    ];
    const summary = await syncWearableSource(
      fakeConnector({}, [
        // No day attached — must not be scored against any day's tokens,
        // but corpus support still applies: 0.7*(0.8*0.9)+0.10 = 0.604 -> review.
        { id: "nat-1", content: "User volunteers at the food bank every month with the team." },
      ]),
      settings({ memoryMode: "smart", importNativeMemories: "smart" }),
      config(),
      { days: 1 },
      deps,
    );
    assert.equal(dayBodiesRequested, 0, "native import must not read day bodies");
    assert.equal(summary.nativeMemoriesImported, 1);
    const attrs = memoryWrites[0].options.structuredAttributes as Record<string, string>;
    assert.equal(attrs.corroboratedBySources, undefined, "no cross-source evidence without a day");
    assert.equal(attrs.supportingMemoryId, "fact-9", "corpus support still applies");
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("facts written earlier in a multi-day backfill support later days in the same run", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const byDate = {
      "2026-06-10": [
        makeConversation("c1", "2026-06-10", [
          { speaker: "user", isWearer: true, text: "The launch moved to September twelfth after the vendor call." },
          { speaker: "Speaker 2", text: "September twelfth confirmed with the vendor on the call." },
        ]),
      ],
      "2026-06-11": [
        makeConversation("c2", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "Reminder that the launch moved to September twelfth after the vendor call." },
          { speaker: "Speaker 2", text: "Yes, the September date is locked in now." },
        ]),
      ],
    };
    const { deps, memoryWrites } = makeDeps(memoryDir);
    assert.ok(deps.memoryGen);
    // Borderline confidence so day 2 only crosses the auto threshold
    // with the +0.10 corpus-support boost from day 1's write.
    let call = 0;
    deps.memoryGen.extract = async () => {
      call += 1;
      return {
        facts: [
          {
            category: "fact",
            content:
              call === 1
                ? "The launch moved to September twelfth after the vendor call."
                : "Launch moved to September twelfth after the vendor call.",
            confidence: 0.75,
            tags: [],
          },
        ],
        profileUpdates: [],
        entities: [],
        questions: [],
      };
    };
    // listSupportMemories reflects what this run has written so far —
    // mirroring storage, whose readAllMemories cache invalidates on
    // every write.
    deps.listSupportMemories = async () =>
      memoryWrites.map((write, index) => ({ id: `mem-${index + 1}`, content: write.content }));

    const summary = await syncWearableSource(
      fakeConnector(byDate),
      settings({ memoryMode: "smart" }),
      config(),
      { days: 2 },
      deps,
    );
    assert.equal(summary.memoriesCreated, 2);
    assert.equal(memoryWrites[0].options.status, "pending_review", "day 1 borderline stays in review");
    assert.equal(memoryWrites[1].options.status, "active", "day 2 lifted by day 1's write");
    const attrs = memoryWrites[1].options.structuredAttributes as Record<string, string>;
    assert.equal(attrs.supportingMemoryId, "mem-1");
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a second device's day write invalidates the first device's memory-pass completion", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const day = "2026-06-11";
    const conversationFor = (source: string) =>
      makeConversation(`${source}-c1`, day, [
        { speaker: "user", isWearer: true, text: "We are moving the launch to September twelfth after the vendor call today." },
        { speaker: "Speaker 2", text: "The vendor confirmed the September launch date on the call." },
      ]);
    const { deps } = makeDeps(memoryDir);

    // Device A syncs first and completes its memory pass for the day.
    const connectorA = { ...fakeConnector({ [day]: [conversationFor("a")] }), id: "sourcea" };
    await syncWearableSource(connectorA, settings({ memoryMode: "smart" }), config(), { days: 1 }, deps);
    let state = await loadSyncState(memoryDir);
    assert.ok(state.sources.sourcea.memoryDayHashes?.[day], "A's pass recorded");

    // Device B then writes a transcript for the same day: A's
    // completion record for that day must be invalidated so A's next
    // sync re-scores with B's evidence available.
    const connectorB = { ...fakeConnector({ [day]: [conversationFor("b")] }), id: "sourceb" };
    await syncWearableSource(connectorB, settings({ memoryMode: "smart" }), config(), { days: 1 }, deps);
    state = await loadSyncState(memoryDir);
    assert.equal(
      state.sources.sourcea.memoryDayHashes?.[day],
      undefined,
      "A's completion cleared by B's new same-day evidence",
    );
    assert.ok(state.sources.sourceb.memoryDayHashes?.[day], "B's own pass recorded");
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a promotion-only re-pass still fires the reindex hook", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const day = "2026-06-11";
    const byDate = {
      [day]: [
        makeConversation("c1", day, [
          { speaker: "user", isWearer: true, text: "We are moving the launch to September twelfth after the vendor call today." },
          { speaker: "Speaker 2", text: "The vendor confirmed the September launch date on the call." },
        ]),
      ],
    };
    const { deps, reindexes, memoryWrites } = makeDeps(memoryDir);
    assert.ok(deps.memoryGen);
    const borderline = "The launch moved to September twelfth after the vendor call.";
    deps.memoryGen.extract = async () => ({
      facts: [{ category: "fact", content: borderline, confidence: 0.75, tags: [] }],
      profileUpdates: [],
      entities: [],
      questions: [],
    });

    // Sync 1: borderline fact lands in review. Reindex fires (a memory
    // was created).
    await syncWearableSource(fakeConnector(byDate), settings({ memoryMode: "smart" }), config(), { days: 1 }, deps);
    assert.equal(memoryWrites[0].options.status, "pending_review");
    const reindexesAfterFirst = reindexes.count;

    // Another source's same-day transcript arrives, then sync 1's
    // source re-passes: unchanged transcript, duplicate fact — but now
    // corroborated, so it PROMOTES. The reindex hook must still fire.
    const written: string[] = [];
    deps.memoryGen.writer.findWearableMemoryByContent = async (content) =>
      content.trim() === borderline ? { id: "mem-1", status: "pending_review" } : null;
    deps.memoryGen.writer.promoteWearableMemory = async (id) => {
      written.push(id);
      return true;
    };
    deps.memoryGen.writer.hasFactContentHash = async (content) =>
      content.trim() === borderline;
    deps.readOtherSourceDayBodies = async () =>
      new Map([["bee", "They said the launch moves to September twelfth right after that vendor call wrapped."]]);
    // Clear the completion record the way a sibling-source write would.
    const { loadSyncState: load, saveSyncState: save } = await import("./sync-state.js");
    const state = await load(memoryDir);
    delete state.sources.testsource.memoryDayHashes?.[day];
    await save(memoryDir, state);

    const second = await syncWearableSource(
      fakeConnector(byDate),
      settings({ memoryMode: "smart" }),
      config(),
      { days: 1 },
      deps,
    );
    assert.equal(second.transcriptsWritten.length, 0, "no transcript write");
    assert.equal(second.memoriesPromoted, 1, "promotion happened");
    assert.deepEqual(written, ["mem-1"]);
    assert.ok(
      reindexes.count > reindexesAfterFirst,
      "reindex fired for the promotion-only run",
    );
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a transcript write failure prevents the sync watermark from advancing", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-"));
  try {
    const { deps } = makeDeps(memoryDir);
    deps.writeDayTranscript = async () => {
      throw new Error("disk full");
    };
    await assert.rejects(
      syncWearableSource(
        fakeConnector({
          "2026-06-11": [
            makeConversation("c1", "2026-06-11", [
              { speaker: "user", isWearer: true, text: "Something memorable happened today at the office." },
              { speaker: "Speaker 2", text: "It really did, everyone was talking about it after." },
            ]),
          ],
        }),
        settings(),
        config(),
        { days: 1 },
        deps,
      ),
      /disk full/,
    );
    const state = await loadSyncState(memoryDir);
    assert.equal(state.sources.testsource, undefined, "watermark must not advance");
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("configured non-English off-the-record markers elide a span end to end", async () => {
  const memoryDir = mkdtempSync(path.join(tmpdir(), "remnic-pipeline-otr-"));
  try {
    const byDate = {
      "2026-06-11": [
        makeConversation("c1", "2026-06-11", [
          { speaker: "user", isWearer: true, text: "えーと、ここからはオフレコでお願いします。" },
          { speaker: "Speaker 2", text: "買収の金額は非公開です。" },
          { speaker: "user", isWearer: true, text: "オンレコに戻ります。" },
          { speaker: "Speaker 2", text: "bueno, 天気の話をしましょう。" },
        ]),
      ],
    };
    const { deps, written } = makeDeps(memoryDir);
    const summary = await syncWearableSource(
      fakeConnector(byDate),
      settings({ memoryMode: "off" }),
      config({ offTheRecordEnabled: true, fillerTokens: ["bueno"] }),
      { days: 1 },
      deps,
    );

    assert.equal(summary.transcriptsWritten.length, 1);
    const body = written[0]?.serialized ?? "";
    assert.ok(!body.includes("買収の金額は非公開です"), "off-record segment must not be stored");
    assert.ok(body.includes("[off the record"), "elision placeholder is visible");
    assert.ok(body.includes("[back on the record]"), "span closes on the Japanese end marker");
    assert.ok(body.includes("天気の話をしましょう"), "on-record speech survives");
    assert.ok(!body.includes("えーと"), "Japanese filler is stripped");
    assert.ok(!body.includes("bueno"), "configured filler token is stripped");
    assert.equal(summary.segmentsDropped, 1);
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});
