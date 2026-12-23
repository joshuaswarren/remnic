import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "./config.js";
import { writePair } from "./contradiction/contradiction-review.js";
import {
  collectProactiveSignals,
  formatProactiveSignalsSection,
  clearProactiveCommitmentsCacheForTest,
  invalidateProactiveSignalsSectionCache,
  maybeBuildProactiveSignalsSection,
  readContainedFileUtf8,
  readRecentCommitmentsFromDir,
  selectTopProactiveSignals,
} from "./proactive-surfacing.js";
import type { MemoryFile } from "./types.js";

test("selectTopProactiveSignals enforces strict top-3 cap and ranks contradictions > commitments > recent questions", () => {
  const nowMs = Date.parse("2026-12-19T18:00:00.000Z");
  const selected = selectTopProactiveSignals({
    nowMs,
    contradictions: [
      {
        id: "c1",
        kind: "contradiction",
        text: "Conflicting LiteLLM port configuration on jarvis-ml (4000 vs 4399).",
        score: 0.95,
        createdAt: "2026-12-19T12:00:00.000Z",
      },
    ],
    commitments: [
      {
        id: "m1",
        kind: "commitment",
        text: "Ship all 4 Remnic user-facing breakthroughs live on jarvis-ml tonight.",
        score: 0.92,
        createdAt: "2026-12-19T16:00:00.000Z",
      },
      {
        id: "m2",
        kind: "commitment",
        text: "Verify macstudio standby recall parity after live rollout.",
        score: 0.88,
        createdAt: "2026-12-19T15:00:00.000Z",
      },
    ],
    questions: [
      {
        id: "q-stale-feb",
        kind: "question",
        text: "Old pre-tuning February question from bulk import backlog?",
        score: 0.99,
        createdAt: "2026-02-15T10:00:00.000Z",
      },
      {
        id: "q-fresh",
        kind: "question",
        text: "Should Mac Studio standby enable proactive extraction during failover?",
        score: 0.9,
        createdAt: "2026-12-18T10:00:00.000Z",
      },
    ],
  });

  assert.equal(selected.length, 3, "strictly capped at 3 items total");
  assert.deepEqual(
    selected.map((i) => i.id),
    ["c1", "m1", "m2"],
  );
  assert.equal(selected[0].kind, "contradiction");
  assert.equal(selected[1].kind, "commitment");
});

test("selectTopProactiveSignals quarantines stale pre-tuning questions out of surfacing without deleting them", () => {
  const nowMs = Date.parse("2026-12-19T18:00:00.000Z");
  const selected = selectTopProactiveSignals({
    nowMs,
    maxQuestionAgeDays: 30,
    questions: [
      {
        id: "q-feb-1",
        kind: "question",
        text: "Pre-tuning Feb question one about legacy setting?",
        score: 1.0,
        createdAt: "2026-02-20T00:00:00.000Z",
      },
      {
        id: "q-mar-2",
        kind: "question",
        text: "Pre-tuning March question two about legacy setting?",
        score: 0.95,
        createdAt: "2026-03-10T00:00:00.000Z",
      },
      {
        id: "q-dec-active",
        kind: "question",
        text: "Which GPU should host the nightly autoresearch adapter run?",
        score: 0.85,
        createdAt: "2026-12-18T12:00:00.000Z",
      },
    ],
  });

  assert.equal(selected.length, 1);
  assert.equal(selected[0].id, "q-dec-active");
});

test("collectProactiveSignals combines live review pairs, active commitments, and unanswered recent questions", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-signals-"));
  try {
    const pair = writePair(dir, {
      memoryIds: ["mem-1", "mem-2"],
      verdict: "contradicts",
      confidence: 0.92,
      rationale: "Conflicting deployment target host for standby daemon",
      detectedAt: "2026-12-19T14:00:00.000Z",
      namespace: "default",
    });

    const activeCommitment: MemoryFile = {
      path: path.join(dir, "commit-1.md"),
      content: "Run end-to-end live recall proof on jarvis-ml after merge.",
      frontmatter: {
        id: "commit-1",
        category: "commitment",
        created: "2026-12-19T10:00:00.000Z",
        updated: "2026-12-19T10:00:00.000Z",
        source: "extraction",
        confidence: 0.9,
        confidenceTier: "explicit",
        tags: [],
        status: "active",
      },
    };
    const retiredCommitment: MemoryFile = {
      path: path.join(dir, "commit-old.md"),
      content: "Retired commitment that must not surface.",
      frontmatter: {
        id: "commit-old",
        category: "commitment",
        created: "2026-12-10T10:00:00.000Z",
        updated: "2026-12-10T10:00:00.000Z",
        source: "extraction",
        confidence: 0.95,
        confidenceTier: "explicit",
        tags: [],
        status: "superseded",
      },
    };

    const signals = collectProactiveSignals({
      memoryDir: dir,
      namespace: "default",
      memories: [activeCommitment, retiredCommitment],
      questions: [
        {
          id: "q-answered",
          question: "Already resolved question?",
          priority: 1,
          created: "2026-12-19T12:00:00.000Z",
          resolved: true,
        },
        {
          id: "q-open",
          question: "Should default-ON release include instant rule promotion?",
          priority: 0.85,
          created: "2026-12-19T12:00:00.000Z",
          resolved: false,
        },
      ],
      nowMs: Date.parse("2026-12-19T18:00:00.000Z"),
    });

    assert.equal(signals.length, 3);
    assert.deepEqual(
      signals.map((s) => s.id),
      [pair.pairId, "commit-1", "q-open"],
    );

    const rendered = formatProactiveSignalsSection(signals);
    assert.ok(rendered);
    assert.match(rendered, /^## Proactive Signals/m);
    assert.match(rendered, /\*\*\[contradiction\]\*\*/);
    assert.match(rendered, /\*\*\[commitment\]\*\*/);
    assert.match(rendered, /\*\*\[question\]\*\*/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection honors asOfMs skip, enabled=false, fail-open, and questions tier", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-helper-"));
  try {
    const fakeConfig = parseConfig({
      creationMemoryEnabled: true,
      commitmentLedgerEnabled: true,
    });

    assert.equal(
      await maybeBuildProactiveSignalsSection({
        enabled: false,
        config: fakeConfig,
        memoryDir: dir,
        readAllMemories: async () => [],
      }),
      null,
    );

    assert.equal(
      await maybeBuildProactiveSignalsSection({
        enabled: true,
        asOfMs: Date.parse("2026-11-01T00:00:00.000Z"),
        config: fakeConfig,
        memoryDir: dir,
        readAllMemories: async () => [],
      }),
      null,
    );

    const section = await maybeBuildProactiveSignalsSection({
      enabled: true,
      config: fakeConfig,
      memoryDir: dir,
      readAllMemories: async () => {
        throw new Error("simulated storage error");
      },
      readQuestions: async () => [
        {
          id: "q-live-1",
          question: "Should default-ON release include proactive surfacing?",
          priority: 0.9,
          created: new Date().toISOString(),
          resolved: false,
        },
      ],
    });
    assert.ok(section);
    assert.match(section, /\*\*\[question\]\*\*/);
    assert.match(section, /default-ON release/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readRecentCommitmentsFromDir reads only active commitments from commitments/ and maybeBuildProactiveSignalsSection enforces timeout", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-dir-"));
  try {
    const commitDir = path.join(dir, "commitments", "2026-12-19");
    await mkdir(commitDir, { recursive: true });
    await writeFile(
      path.join(commitDir, "c-active.md"),
      "---\nid: c-active\ncategory: commitment\nstatus: active\nconfidence: 0.92\nupdated: 2026-12-19T12:00:00.000Z\n---\n\nDeploy all 4 Remnic breakthroughs tonight.\n",
      "utf8",
    );
    await writeFile(
      path.join(commitDir, "c-done.md"),
      "---\nid: c-done\ncategory: commitment\nstatus: superseded\nconfidence: 0.99\n---\n\nOld completed commitment.\n",
      "utf8",
    );
    const items = await readRecentCommitmentsFromDir(dir);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.id, "c-active");

    // SAFETY: unit test exercises only the commitmentLedgerEnabled capability field read by resolveCreationMemoryCapabilities.
    const cfg = { commitmentLedgerEnabled: true } as Parameters<typeof maybeBuildProactiveSignalsSection>[0]["config"];
    const section = await maybeBuildProactiveSignalsSection({
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "default",
    });
    assert.ok(section && section.includes("Deploy all 4 Remnic breakthroughs tonight."));

    const timedOut = await maybeBuildProactiveSignalsSection({
      enabled: true,
      config: cfg,
      memoryDir: dir,
      readAllMemories: () => new Promise((resolve) => setTimeout(() => resolve([]), 500)),
      maxWaitMs: 25,
    });
    assert.equal(timedOut, null);
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("readRecentCommitmentsFromDir handles CRLF, missing confidence default 0.85, and skips non-frontmatter ciphertext", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-crlf-"));
  try {
    const commitDir = path.join(dir, "commitments", "2026-12-19");
    await mkdir(commitDir, { recursive: true });
    await writeFile(
      path.join(commitDir, "c-crlf-active.md"),
      "---\r\nid: c-crlf-active\r\ncategory: commitment\r\nstatus: active\r\n---\r\n\r\nShip verified release.\r\n",
      "utf8",
    );
    await writeFile(
      path.join(commitDir, "c-crlf-superseded.md"),
      "---\r\nid: c-crlf-superseded\r\ncategory: commitment\r\nstatus: superseded\r\n---\r\n\r\nSuperseded item.\r\n",
      "utf8",
    );
    await writeFile(
      path.join(commitDir, "c-encrypted.md"),
      "ENGRAM_ENC_V1:base64ciphertextpayloadwithoutfrontmatter",
      "utf8",
    );
    await writeFile(
      path.join(commitDir, "c-nocat.md"),
      "---\nid: c-nocat\nstatus: active\n---\n\nMissing category must be skipped.\n",
      "utf8",
    );
    const items = await readRecentCommitmentsFromDir(dir);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.id, "c-crlf-active");
    assert.equal(items[0]?.score, 0.85);
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection preserves commitments and questions when contradiction queue read hangs past deadline", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-contra-timeout-"));
  try {
    // SAFETY: unit test exercises only the commitmentLedgerEnabled capability field read by resolveCreationMemoryCapabilities.
    const cfg = { commitmentLedgerEnabled: true } as Parameters<typeof maybeBuildProactiveSignalsSection>[0]["config"];
    const section = await maybeBuildProactiveSignalsSection({
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "default",
      maxWaitMs: 80,
      readAllMemories: async () => [
        {
          path: path.join(dir, "commitments", "c-survive.md"),
          content: "Keep commitments visible when review queue stalls.",
          frontmatter: {
            id: "c-survive",
            category: "commitment",
            created: "2026-12-19T12:00:00.000Z",
            updated: "2026-12-19T12:00:00.000Z",
            source: "extraction",
            confidence: 0.95,
            confidenceTier: "explicit",
            tags: [],
            status: "active",
          },
        },
      ],
      readQuestions: async () => [
        {
          id: "q-survive",
          question: "Should we cut the next default-ON release today?",
          priority: 0.9,
          resolved: false,
          created: new Date().toISOString(),
        },
      ],
      listContradictions: () => new Promise(() => {}),
    });
    assert.ok(section, "already-loaded commitments and questions must survive contradiction timeout");
    assert.match(section, /Keep commitments visible/);
    assert.match(section, /default-ON release/);
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection preserves loaded commitments when readQuestions stalls past deadline", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-stalled-q-"));
  try {
    // SAFETY: unit test exercises only the commitmentLedgerEnabled capability field read by resolveCreationMemoryCapabilities.
    const cfg = { commitmentLedgerEnabled: true } as Parameters<typeof maybeBuildProactiveSignalsSection>[0]["config"];
    let questionReadCalls = 0;
    const opts = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "default",
      maxWaitMs: 40,
      readAllMemories: async () => [
        {
          path: path.join(dir, "commitments", "c-stalled-q.md"),
          content: "Commitment must survive when question reader stalls.",
          frontmatter: {
            id: "c-stalled-q",
            category: "commitment" as const,
            created: "2026-12-19T12:00:00.000Z",
            updated: "2026-12-19T12:00:00.000Z",
            source: "extraction",
            confidence: 0.94,
            confidenceTier: "explicit" as const,
            tags: [],
            status: "active" as const,
          },
        },
      ],
      readQuestions: () => {
        questionReadCalls += 1;
        return new Promise<never>(() => {});
      },
      listContradictions: async () => ({ pairs: [] }),
    };
    const section = await maybeBuildProactiveSignalsSection({ ...opts, corpusVersion: 1 });
    const section2 = await maybeBuildProactiveSignalsSection({ ...opts, corpusVersion: 2 });
    const section3 = await maybeBuildProactiveSignalsSection({ ...opts, corpusVersion: 3 });
    assert.ok(section, "loaded commitment must survive stalled readQuestions");
    assert.match(section, /Commitment must survive when question reader stalls/);
    assert.ok(section2, "repeated recall while readQuestions is stalled must still surface commitments");
    assert.match(section2, /Commitment must survive when question reader stalls/);
    assert.ok(section3, "version-bumped recall while readQuestions is stalled must still surface commitments");
    assert.equal(questionReadCalls, 1, "repeated recalls across corpusVersion bumps must not pile up duplicate stalled readQuestions calls");
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a swrTtlMs above the 10-minute stale bound cannot serve an over-age entry", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-swr-ttlcap-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    let t = Date.now();
    let questionReads = 0;
    const options = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "swr-ttlcap",
      // 20-minute TTL: without clamping, the fresh-hit check would serve
      // an 11-minute-old entry instead of paying a fresh bounded build.
      swrTtlMs: 20 * 60_000,
      now: () => t,
      readQuestions: async () => {
        questionReads += 1;
        return [{ id: "q-ttlcap", question: `open question ${questionReads}`, priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    };

    const first = await maybeBuildProactiveSignalsSection(options);
    assert.equal(questionReads, 1);

    t += 11 * 60_000;
    const second = await maybeBuildProactiveSignalsSection(options);
    assert.equal(questionReads, 2, "over-age entry must pay a fresh bounded build, not serve from cache");
    assert.ok(second && second.includes("open question 2"));
    assert.notEqual(second, first);
  } finally {
    invalidateProactiveSignalsSectionCache();
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection preserves contradiction pairs already found before sub-deadline stall", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-partial-contra-"));
  try {
    // SAFETY: unit test exercises only the commitmentLedgerEnabled capability field read by resolveCreationMemoryCapabilities.
    const cfg = { commitmentLedgerEnabled: false } as Parameters<typeof maybeBuildProactiveSignalsSection>[0]["config"];
    const section = await maybeBuildProactiveSignalsSection({
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "default",
      maxWaitMs: 60,
      listContradictions: (_signal, onMatch) => {
        onMatch?.({
          pairId: "pair-partial-1",
          verdict: "contradicts",
          rationale: "Partial scan found live endpoint conflict before stall",
          memoryIds: ["m1", "m2"],
          confidence: 0.94,
          detectedAt: new Date().toISOString(),
        });
        return new Promise(() => {});
      },
    });
    assert.ok(section, "already-matched contradiction must surface when remainder of queue stalls");
    assert.match(section, /Partial scan found live endpoint conflict before stall/);
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection preserves commitments from a fast store when a second store stalls", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dirA = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-storeA-"));
  const dirB = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-storeB-"));
  try {
    await mkdir(path.join(dirA, "commitments", "2026-12-19"), { recursive: true });
    await mkdir(path.join(dirB, "commitments", "2026-12-19"), { recursive: true });
    await writeFile(
      path.join(dirA, "commitments", "2026-12-19", "c-fast.md"),
      "---\nid: c-fast\ncategory: commitment\nstatus: active\nconfidence: 0.96\nupdated: 2026-12-19T12:00:00.000Z\n---\n\nFast store commitment survives sibling stall.\n",
      "utf8",
    );
    await writeFile(
      path.join(dirB, "commitments", "2026-12-19", "c-slow.md"),
      "---\nid: c-slow\ncategory: commitment\nstatus: active\n---\n\nSlow store item.\n",
      "utf8",
    );
    // SAFETY: unit test exercises only the commitmentLedgerEnabled capability field read by resolveCreationMemoryCapabilities.
    const cfg = { commitmentLedgerEnabled: true } as Parameters<typeof maybeBuildProactiveSignalsSection>[0]["config"];
    const section = await maybeBuildProactiveSignalsSection({
      enabled: true,
      config: cfg,
      memoryDir: dirA,
      memoryDirSources: [
        {
          dir: dirA,
          corpusVersion: 1,
          cacheKeyId: "kA",
          readMemoryByPath: async (fp) => ({
            path: fp,
            content: "Fast store commitment survives sibling stall.",
            frontmatter: {
              id: "c-fast",
              category: "commitment",
              created: "2026-12-19T12:00:00.000Z",
              updated: "2026-12-19T12:00:00.000Z",
              source: "extraction",
              confidence: 0.96,
              confidenceTier: "explicit",
              tags: [],
              status: "active",
            },
          }),
        },
        {
          dir: dirB,
          corpusVersion: 1,
          cacheKeyId: "kB",
          readMemoryByPath: () => new Promise(() => {}),
        },
      ],
      namespace: "default",
      maxWaitMs: 60,
      listContradictions: async () => ({ pairs: [] }),
    });
    assert.ok(section, "fast store commitment must appear even when second store stalls");
    assert.match(section, /Fast store commitment survives sibling stall/);
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection preserves commitments already read within the same store when a later file stalls", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-same-store-"));
  try {
    const dayDir = path.join(dir, "commitments", "2026-12-19");
    await mkdir(dayDir, { recursive: true });
    // Reverse lexical scan reads z-fast.md before a-slow.md.
    await writeFile(path.join(dayDir, "z-fast.md"), "placeholder", "utf8");
    await writeFile(path.join(dayDir, "a-slow.md"), "placeholder", "utf8");
    // SAFETY: unit test exercises only the commitmentLedgerEnabled capability field read by resolveCreationMemoryCapabilities.
    const cfg = { commitmentLedgerEnabled: true } as Parameters<typeof maybeBuildProactiveSignalsSection>[0]["config"];
    let slowReads = 0;
    const opts = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      memoryDirSources: [
        {
          dir,
          corpusVersion: 1,
          cacheKeyId: "k-same",
          readMemoryByPath: (fp: string) => {
            if (fp.endsWith("z-fast.md")) {
              return Promise.resolve({
                path: fp,
                content: "Same-store fast commitment survives later file stall.",
                frontmatter: {
                  id: "c-same-fast",
                  category: "commitment" as const,
                  created: "2026-12-19T12:00:00.000Z",
                  updated: "2026-12-19T12:00:00.000Z",
                  source: "extraction",
                  confidence: 0.95,
                  confidenceTier: "explicit" as const,
                  tags: [],
                  status: "active" as const,
                },
              });
            }
            slowReads += 1;
            return new Promise<never>(() => {});
          },
        },
      ],
      namespace: "default",
      maxWaitMs: 60,
      listContradictions: async () => ({ pairs: [] }),
    };
    const section1 = await maybeBuildProactiveSignalsSection(opts);
    const section2 = await maybeBuildProactiveSignalsSection(opts);
    assert.ok(section1, "fast commitment in same store must surface when later file read stalls");
    assert.match(section1, /Same-store fast commitment survives later file stall/);
    assert.ok(section2, "second recall must also surface fast commitment from shared flight");
    assert.match(section2, /Same-store fast commitment survives later file stall/);
    assert.equal(slowReads, 1, "second recall must share pending flight instead of starting duplicate slow read");
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("readRecentCommitmentsFromDir bounds stalled scans across hot-cache-disabled recalls and corpusVersion bumps", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-bounded-flight-"));
  try {
    const commitDir = path.join(dir, "commitments", "2026-12-19");
    await mkdir(commitDir, { recursive: true });
    await writeFile(path.join(commitDir, "z-fast.md"), "---\nid: c-fast\ncategory: commitment\nstatus: active\n---\nFast commitment\n", "utf8");
    await writeFile(path.join(commitDir, "a-slow.md"), "---\nid: c-slow\ncategory: commitment\nstatus: active\n---\nSlow commitment\n", "utf8");

    let slowReads = 0;
    const reader = (fp: string) => {
      if (fp.endsWith("z-fast.md")) {
        return Promise.resolve({
          path: fp,
          content: "Fast commitment",
          frontmatter: {
            id: "c-fast",
            category: "commitment" as const,
            created: "2026-12-19T12:00:00.000Z",
            updated: "2026-12-19T12:00:00.000Z",
            source: "extraction",
            confidence: 0.9,
            confidenceTier: "explicit" as const,
            tags: [],
            status: "active" as const,
          },
        });
      }
      slowReads += 1;
      return new Promise<never>(() => {});
    };

    const runWithTimeout = (corpusVersion: number, hotCacheEnabled: boolean) => {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      return readRecentCommitmentsFromDir(
        dir,
        Date.now(),
        ac.signal,
        corpusVersion,
        reader,
        "key-1",
        { hotCacheEnabled, hotCacheTtlMs: 60_000 },
      );
    };

    // Call 1 (hotCacheEnabled=false) stalls on a-slow.md; Call 2 (hotCacheEnabled=false)
    // and Call 3 (corpusVersion bumped 1 -> 2) must NOT start duplicate scans while stalled.
    const r1 = await runWithTimeout(1, false);
    assert.equal(r1.length, 1);
    const r2 = await runWithTimeout(1, false);
    assert.equal(r2.length, 0);
    const r3 = await runWithTimeout(2, true);
    assert.equal(r3.length, 0);
    assert.equal(slowReads, 1, "must keep at most one outstanding scan per store across cache-disabled and version-bumped recalls");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("listPairsAsync shares a single in-flight queue scan across concurrent callers", async () => {
  const { listPairsAsync } = await import("./contradiction/contradiction-review.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-contradiction-flight-"));
  try {
    const reviewDir = path.join(dir, ".review", "contradictions");
    await mkdir(reviewDir, { recursive: true });
    await writeFile(
      path.join(reviewDir, "pair-1.json"),
      JSON.stringify({
        pairId: "pair-1",
        memoryIds: ["m1", "m2"],
        verdict: "contradicts",
        reasoning: "Conflict",
        detectedAt: "2026-12-19T12:00:00.000Z",
      }),
      "utf8",
    );
    const [a, b] = await Promise.all([
      listPairsAsync(dir, { filter: "unresolved", limit: 10 }),
      listPairsAsync(dir, { filter: "unresolved", limit: 10 }),
    ]);
    assert.equal(a.pairs.length, 1);
    assert.equal(b.pairs.length, 1);
    assert.equal(a.pairs[0]?.pairId, "pair-1");
    assert.equal(b.pairs[0]?.pairId, "pair-1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readContainedFileUtf8 blocks reading outside root when an ancestor directory is swapped to a symlink before open", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "remnic-contained-swap-"));
  try {
    const rootDir = path.join(base, "commitments");
    const subDir = path.join(rootDir, "2026-12-19");
    const outsideDir = path.join(base, "outside");
    await mkdir(subDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const insideFile = path.join(subDir, "c1.md");
    const outsideFile = path.join(outsideDir, "c1.md");
    await writeFile(insideFile, "INSIDE_OK", "utf8");
    await writeFile(outsideFile, "OUTSIDE_SECRET", "utf8");

    const realRoot = await realpath(rootDir);
    const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    const targetPath = path.join(realRoot, "2026-12-19", "c1.md");

    // Simulate an attacker swapping the ancestor directory to a symlink pointing outside root right before open()
    const res = await readContainedFileUtf8(targetPath, rootPrefix, {
      beforeOpen: async () => {
        await rename(path.join(realRoot, "2026-12-19"), path.join(base, "saved-sub"));
        await symlink(outsideDir, path.join(realRoot, "2026-12-19"));
      },
    });
    assert.equal(res.content, "", "must refuse to read file when ancestor dir was swapped outside root before open");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("readRuleMemoriesFast deduplicates concurrent cold-cache scans and preserves throwOnIoError for promotion", async () => {
  const { invalidateRuleMemoriesFastCache, readRuleMemoriesFast } = await import("./rule-memories-fast.js");
  invalidateRuleMemoriesFastCache();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-rules-flight-"));
  try {
    const ruleDir = path.join(dir, "rules", "2026-12-19");
    await mkdir(ruleDir, { recursive: true });
    const ruleFile = path.join(ruleDir, "rule-1.md");
    await writeFile(ruleFile, "---\nid: rule-1\ncategory: rule\nstatus: active\n---\nAlways verify before merge.\n", "utf8");

    let readCalls = 0;
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let failRead = false;
    let corpusVersion = 1;

    const fakeStorage = {
      dir,
      getMemoryCorpusVersion: () => corpusVersion,
      hotCacheTtlMs: () => 60_000,
      isHotCacheEnabled: () => true,
      hotCacheKeyId: () => "key-a",
      readMemoryByPath: async (fp: string) => {
        readCalls += 1;
        await gate;
        if (failRead) throw new Error("EIO simulated");
        return {
          path: fp,
          content: "Always verify before merge.",
          frontmatter: {
            id: "rule-1",
            category: "rule" as const,
            created: "2026-12-19T12:00:00.000Z",
            updated: "2026-12-19T12:00:00.000Z",
            source: "correction",
            confidence: 0.95,
            confidenceTier: "explicit" as const,
            tags: [],
            status: "active" as const,
          },
        };
      },
    };

    const concurrent = Promise.all([
      readRuleMemoriesFast(fakeStorage),
      readRuleMemoriesFast(fakeStorage),
      readRuleMemoriesFast(fakeStorage),
      readRuleMemoriesFast(fakeStorage),
      readRuleMemoriesFast(fakeStorage),
    ]);
    await new Promise((r) => setTimeout(r, 25));
    releaseRead();
    const results = await concurrent;
    assert.equal(readCalls, 1, "5 concurrent cold-cache recalls must share a single underlying rule file read");
    for (const batch of results) {
      assert.equal(batch.length, 1);
      assert.equal(batch[0]?.frontmatter.id, "rule-1");
    }

    // Now simulate an I/O error on a new corpus version: recall caller (throwOnIoError=false)
    // gets [] while concurrent promotion caller (throwOnIoError=true) receives the thrown error.
    // The rule file changes too: an unchanged file is served from the kept copy and is not read.
    await writeFile(ruleFile, "---\nid: rule-1\ncategory: rule\nstatus: active\n---\nAlways verify before a merge.\n", "utf8");
    corpusVersion = 2;
    failRead = true;
    const [recallRes, promoOutcome] = await Promise.all([
      readRuleMemoriesFast(fakeStorage, { throwOnIoError: false }),
      readRuleMemoriesFast(fakeStorage, { throwOnIoError: true }).then(
        () => "resolved",
        (err) => (err instanceof Error ? err.message : String(err)),
      ),
    ]);
    assert.equal(recallRes.length, 0);
    assert.match(promoOutcome, /EIO simulated/);
    assert.equal(readCalls, 2, "concurrent recall and promotion callers on v2 must still share one scan");

    // Mid-flight invalidation must prevent a joining caller from reusing the invalidated scan.
    failRead = false;
    let releaseInv!: () => void;
    const invGate = new Promise<void>((resolve) => {
      releaseInv = resolve;
    });
    let invPhase = 0;
    const invStorage = {
      ...fakeStorage,
      readMemoryByPath: async (fp: string) => {
        invPhase += 1;
        const callNum = invPhase;
        if (callNum === 1) await invGate;
        return {
          path: fp,
          content: callNum === 1 ? "Stale rule" : "Fresh rule",
          frontmatter: {
            id: callNum === 1 ? "rule-stale" : "rule-fresh",
            category: "rule" as const,
            created: "2026-12-19T12:00:00.000Z",
            updated: "2026-12-19T12:00:00.000Z",
            source: "correction",
            confidence: 0.95,
            confidenceTier: "explicit" as const,
            tags: [],
            status: "active" as const,
          },
        };
      },
    };
    const stalePromise = readRuleMemoriesFast(invStorage);
    await new Promise((r) => setTimeout(r, 15));
    invalidateRuleMemoriesFastCache(dir);
    const freshPromise = readRuleMemoriesFast(invStorage);
    await new Promise((r) => setTimeout(r, 15));
    releaseInv();
    const [staleRes, freshRes] = await Promise.all([stalePromise, freshPromise]);
    assert.equal(staleRes[0]?.frontmatter.id, "rule-stale");
    assert.equal(freshRes[0]?.frontmatter.id, "rule-fresh", "caller joining after invalidation must rescan instead of reusing invalidated flight");
  } finally {
    invalidateRuleMemoriesFastCache();
    await rm(dir, { recursive: true, force: true });
  }
});

test("listPairsAsync does not share an in-flight scan across a resolvePair queue mutation", async () => {
  const { listPairsAsync, resolvePair, writePair } = await import("./contradiction/contradiction-review.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-contradiction-mutate-"));
  try {
    const written = writePair(dir, {
      memoryIds: ["m-a", "m-b"],
      verdict: "contradicts",
      confidence: 0.92,
      rationale: "Conflicting host config",
      detectedAt: "2026-12-19T12:00:00.000Z",
      namespace: "default",
    });
    const scanA = listPairsAsync(dir, { filter: "unresolved", namespace: "default", limit: 10 });
    resolvePair(dir, written.pairId, "both-valid");
    const streamedB: string[] = [];
    const scanB = listPairsAsync(dir, {
      filter: "unresolved",
      namespace: "default",
      limit: 10,
      onMatch: (p) => streamedB.push(p.pairId),
    });
    await scanA;
    const resB = await scanB;
    assert.equal(resB.pairs.length, 0, "scan started after resolvePair must not return stale unresolved pair");
    assert.equal(streamedB.length, 0, "scan started after resolvePair must not stream stale unresolved pair");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("listPairsAsync returns valid pairs to a fresh caller immediately after a prior scan is aborted", async () => {
  const { listPairsAsync, writePair } = await import("./contradiction/contradiction-review.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-contradiction-aborted-retry-"));
  try {
    const written = writePair(dir, {
      memoryIds: ["m-1", "m-2"],
      verdict: "contradicts",
      confidence: 0.91,
      rationale: "Conflicting port setting",
      detectedAt: "2026-12-19T12:00:00.000Z",
      namespace: "default",
    });
    const ac = new AbortController();
    const scanA = listPairsAsync(dir, { filter: "unresolved", namespace: "default", limit: 10, signal: ac.signal });
    ac.abort();
    const scanB = listPairsAsync(dir, { filter: "unresolved", namespace: "default", limit: 10 });
    await scanA;
    const resB = await scanB;
    assert.equal(resB.pairs.length, 1, "fresh caller after an aborted scan must still read the queue");
    assert.equal(resB.pairs[0]?.pairId, written.pairId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readRecentCommitmentsFromDir serializes concurrent hot-cache-disabled recalls without dropping valid commitments", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-nocache-conc-"));
  try {
    const commitDir = path.join(dir, "commitments", "2026-12-19");
    await mkdir(commitDir, { recursive: true });
    await writeFile(
      path.join(commitDir, "c1.md"),
      "---\nid: c-conc\ncategory: commitment\nstatus: active\nconfidence: 0.9\nupdated: 2026-12-19T12:00:00.000Z\n---\n\nBoth hot-cache-disabled recalls must receive this commitment.\n",
      "utf8",
    );
    const [a, b] = await Promise.all([
      readRecentCommitmentsFromDir(dir, Date.now(), undefined, 1, undefined, undefined, { hotCacheEnabled: false }),
      readRecentCommitmentsFromDir(dir, Date.now(), undefined, 1, undefined, undefined, { hotCacheEnabled: false }),
    ]);
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    assert.equal(a[0]?.id, "c-conc");
    assert.equal(b[0]?.id, "c-conc");
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("listPairsAsync skips empty JSON files without truncating subsequent valid pairs", async () => {
  const { listPairsAsync, writePair } = await import("./contradiction/contradiction-review.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-contradiction-empty-json-"));
  try {
    const revDir = path.join(dir, ".review", "contradictions");
    await mkdir(revDir, { recursive: true });
    await writeFile(path.join(revDir, "000-empty.json"), "", "utf8");
    const written = writePair(dir, {
      memoryIds: ["m-10", "m-20"],
      verdict: "contradicts",
      confidence: 0.93,
      rationale: "Valid pair after empty file",
      detectedAt: "2026-12-19T12:00:00.000Z",
      namespace: "default",
    });
    const res = await listPairsAsync(dir, { filter: "unresolved", namespace: "default", limit: 10 });
    assert.equal(res.pairs.length, 1, "empty JSON file must be skipped without aborting scan");
    assert.equal(res.pairs[0]?.pairId, written.pairId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection isolates concurrent readQuestions flights across distinct storage encryption keys", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-qkey-"));
  try {
    // SAFETY: unit test exercises only the commitmentLedgerEnabled capability field read by resolveCreationMemoryCapabilities.
    const cfg = { commitmentLedgerEnabled: false } as Parameters<typeof maybeBuildProactiveSignalsSection>[0]["config"];
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let callsA = 0;
    let callsB = 0;
    const nowIso = new Date().toISOString();

    const pA = maybeBuildProactiveSignalsSection({
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "default",
      questionCacheKeyId: "key-a",
      maxWaitMs: 300,
      readQuestions: async () => {
        callsA += 1;
        await gateA;
        return [{ id: "q-a", question: "Secret question from key A?", priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    });

    const pB = maybeBuildProactiveSignalsSection({
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "default",
      questionCacheKeyId: "key-b",
      maxWaitMs: 300,
      readQuestions: async () => {
        callsB += 1;
        return [{ id: "q-b", question: "Distinct question from key B?", priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    });

    const secB = await pB;
    releaseA();
    const secA = await pA;

    assert.equal(callsA, 1);
    assert.equal(callsB, 1);
    assert.ok(secA && secA.includes("Secret question from key A?") && !secA.includes("key B"));
    assert.ok(secB && secB.includes("Distinct question from key B?") && !secB.includes("key A"));
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection serves stale-while-revalidate: warm hits skip compute, stale hits refresh in background", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-swr-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    let nowMs = 1_000_000;
    let questionReads = 0;
    let currentQuestion = "first proactive question";
    const options = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "swr",
      swrTtlMs: 60_000,
      now: () => nowMs,
      readQuestions: async () => {
        questionReads += 1;
        return [{ id: "q-swr", question: currentQuestion, priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    };

    const first = await maybeBuildProactiveSignalsSection(options);
    assert.ok(first && first.includes("first proactive question"));
    assert.equal(questionReads, 1);

    // Fresh hit: served from cache without touching readQuestions.
    const second = await maybeBuildProactiveSignalsSection(options);
    assert.equal(second, first);
    assert.equal(questionReads, 1);

    // Past TTL: the stale section returns immediately while the bounded
    // background refresh recomputes; the next call sees the new value.
    currentQuestion = "second proactive question";
    nowMs += 61_000;
    const third = await maybeBuildProactiveSignalsSection(options);
    assert.equal(third, first);
    for (let i = 0; i < 100 && questionReads < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(questionReads, 2);
    // Poll until the background refresh's cache write lands — a fixed sleep
    // races slow filesystems.
    let fourth: string | null = null;
    for (let i = 0; i < 200; i += 1) {
      fourth = await maybeBuildProactiveSignalsSection(options);
      if (fourth && fourth.includes("second proactive question")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(fourth && fourth.includes("second proactive question"));
    assert.equal(questionReads, 2);
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection swrTtlMs 0 disables the section cache", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-swr-off-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    let questionReads = 0;
    const options = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "swr-off",
      swrTtlMs: 0,
      readQuestions: async () => {
        questionReads += 1;
        return [{ id: "q-off", question: "uncached question", priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    };
    await maybeBuildProactiveSignalsSection(options);
    await maybeBuildProactiveSignalsSection(options);
    assert.equal(questionReads, 2);
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection fails open when memoryDir is not a string", async () => {
  clearProactiveCommitmentsCacheForTest();
  const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
  // A host adapter handing a malformed dir must never crash recall — the
  // resolve inside the compute must fail open to a null section.
  const section = await maybeBuildProactiveSignalsSection({
    enabled: true,
    config: cfg,
    // SAFETY: deliberately malformed dir — proves the section path fails open
    // instead of propagating path.resolve's TypeError into recall.
    memoryDir: undefined as never,
    namespace: "malformed-dir",
    readQuestions: async () => [],
    listContradictions: async () => ({ pairs: [] }),
  });
  assert.equal(section, null);
});

test("maybeBuildProactiveSignalsSection never caches a deadline-truncated section", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-cut-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    let nowMs = 1_000_000;
    let questionReads = 0;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const options = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "swr-cut",
      swrTtlMs: 60_000,
      maxWaitMs: 40,
      now: () => nowMs,
      readQuestions: async () => {
        questionReads += 1;
        if (questionReads === 1) await gate;
        return [
          { id: "q-cut", question: "gate-held question", priority: 0.9, resolved: false, created: nowIso },
        ];
      },
      listContradictions: async () => ({ pairs: [] }),
    };

    // The first read stalls past the deadline: the section serves partial data
    // to this caller but must never land in the SWR cache.
    const first = await maybeBuildProactiveSignalsSection(options);
    assert.equal(questionReads, 1);
    assert.ok(first === null || !first.includes("gate-held question"));

    releaseGate();
    for (let i = 0; i < 100; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const second = await maybeBuildProactiveSignalsSection(options);
      if (questionReads >= 2) {
        assert.ok(second && second.includes("gate-held question"));
        return;
      }
      assert.equal(second, first);
    }
    assert.fail("second call never recomputed — truncated section was cached");
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection never caches a rejected question collector, even for joiners", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-rej-q-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    let nowMs = 2_000_000;
    let questionReads = 0;
    let failReads = true;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const options = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "swr-rej-q",
      swrTtlMs: 60_000,
      maxWaitMs: 200,
      now: () => nowMs,
      readQuestions: async () => {
        questionReads += 1;
        if (questionReads === 1) {
          await gate;
          if (failReads) throw new Error("questions store down");
        }
        return [
          { id: "q-rej", question: "recovered question", priority: 0.9, resolved: false, created: nowIso },
        ];
      },
      listContradictions: async () => ({ pairs: [] }),
    };

    const firstPromise = maybeBuildProactiveSignalsSection(options);
    // Join the same in-flight question read from a caller with a different
    // section-cache key (the questionKey matches, so it shares the flight).
    await new Promise((resolve) => setTimeout(resolve, 20));
    const joinerPromise = maybeBuildProactiveSignalsSection({ ...options, corpusVersion: 99 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseGate();
    const [first, joiner] = await Promise.all([firstPromise, joinerPromise]);
    assert.equal(questionReads, 1);
    for (const section of [first, joiner]) {
      assert.ok(section === null || !section.includes("recovered question"));
    }

    // Neither the rejected creator's nor the joiner's empty read may be cached.
    failReads = false;
    nowMs += 1;
    const second = await maybeBuildProactiveSignalsSection(options);
    assert.equal(questionReads, 2);
    assert.ok(second && second.includes("recovered question"));
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection never caches a rejected memory or contradiction collector", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-rej-m-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    let nowMs = 3_000_000;
    let memoryReads = 0;
    let listCalls = 0;
    let questionReads = 0;
    let failCollectors = true;
    const options = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "swr-rej-m",
      swrTtlMs: 60_000,
      maxWaitMs: 200,
      now: () => nowMs,
      readAllMemories: async () => {
        memoryReads += 1;
        if (failCollectors) throw new Error("memory store down");
        return [];
      },
      readQuestions: async () => {
        questionReads += 1;
        return [
          { id: "q-m", question: "steady question", priority: 0.9, resolved: false, created: nowIso },
        ];
      },
      listContradictions: async () => {
        listCalls += 1;
        if (failCollectors) throw new Error("contradiction store down");
        return { pairs: [] };
      },
    };

    const first = await maybeBuildProactiveSignalsSection(options);
    assert.equal(memoryReads, 1);
    assert.equal(listCalls, 1);
    assert.ok(first && first.includes("steady question"));

    // The section is served with what loaded, but rejected collectors keep it
    // out of the SWR cache — the next call recomputes every collector.
    failCollectors = false;
    nowMs += 1;
    const second = await maybeBuildProactiveSignalsSection(options);
    assert.equal(memoryReads, 2);
    assert.equal(listCalls, 2);
    assert.equal(questionReads, 2);
    assert.ok(second && second.includes("steady question"));

    // Once every collector settles, the section caches normally.
    nowMs += 1;
    const third = await maybeBuildProactiveSignalsSection(options);
    assert.equal(third, second);
    assert.equal(questionReads, 2);
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection does not cache a build whose readQuestions was truncated by its own deadline", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-truncated-q-"));
  try {
    // SAFETY: unit test exercises only the commitmentLedgerEnabled capability field read by resolveCreationMemoryCapabilities.
    const cfg = { commitmentLedgerEnabled: true } as Parameters<typeof maybeBuildProactiveSignalsSection>[0]["config"];
    // A cold questions scan with an internal deadline resolves to []
    // without throwing; the producer flags the truncation before the
    // promise resolves. The section must not be cached as settled.
    const truncated = { value: false };
    let calls = 0;
    let willTruncate = true;
    const opts = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "default",
      swrTtlMs: 60_000,
      readAllMemories: async () => [],
      readQuestions: async () => {
        calls += 1;
        truncated.value = willTruncate;
        return [];
      },
      readQuestionsTruncated: truncated,
      listContradictions: async () => ({ pairs: [] }),
    };
    await maybeBuildProactiveSignalsSection(opts);
    assert.equal(calls, 1);
    await maybeBuildProactiveSignalsSection(opts);
    assert.equal(calls, 2, "truncated questions read must not be SWR-cached");
    // A subsequent clean read settles and caches normally.
    willTruncate = false;
    await maybeBuildProactiveSignalsSection(opts);
    assert.equal(calls, 3);
    await maybeBuildProactiveSignalsSection(opts);
    assert.equal(calls, 3, "settled build serves from the SWR cache");
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection caches a fully settled build (no collector failures)", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-settled-"));
  try {
    // SAFETY: unit test exercises only the commitmentLedgerEnabled capability field read by resolveCreationMemoryCapabilities.
    const cfg = { commitmentLedgerEnabled: true } as Parameters<typeof maybeBuildProactiveSignalsSection>[0]["config"];
    let calls = 0;
    const opts = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "default",
      swrTtlMs: 60_000,
      readAllMemories: async () => {
        calls += 1;
        return [];
      },
      readQuestions: async () => [],
      listContradictions: async () => ({ pairs: [] }),
    };
    const first = await maybeBuildProactiveSignalsSection(opts);
    const second = await maybeBuildProactiveSignalsSection(opts);
    assert.equal(second, first, "settled build serves from the SWR cache");
    assert.equal(calls, 1, "settled build must be cached");
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maybeBuildProactiveSignalsSection never caches a flight-joiner's view of a truncated questions read", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-join-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    const producerFlag = { value: false };
    let producerReads = 0;
    let joinerReads = 0;
    let releaseProducer: (() => void) | undefined;
    const optionsProducer = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "join",
      swrTtlMs: 60_000,
      readQuestions: async () => {
        producerReads += 1;
        await new Promise<void>((resolve) => {
          releaseProducer = resolve;
        });
        return [];
      },
      readQuestionsTruncated: producerFlag,
      listContradictions: async () => ({ pairs: [] }),
    };
    const optionsJoiner = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "join",
      swrTtlMs: 60_000,
      readQuestions: async () => {
        joinerReads += 1;
        return [{ id: "q-join", question: "joiner question after scan", priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    };
    const producerBuild = maybeBuildProactiveSignalsSection(optionsProducer);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The joiner attaches to the producer's in-flight read and has no
    // truncation flag of its own; the flight itself must carry the
    // producer's degraded state or the joiner caches a missing-questions
    // section for the whole SWR window.
    const joinerBuild = maybeBuildProactiveSignalsSection(optionsJoiner);
    producerFlag.value = true;
    releaseProducer?.();
    await Promise.all([producerBuild, joinerBuild]);
    const third = await maybeBuildProactiveSignalsSection(optionsJoiner);
    assert.equal(joinerReads, 1, "joiner of a truncated flight must recompute, not serve the 30s SWR cache");
    assert.ok(third && third.includes("joiner question after scan"));
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("invalidateProactiveSignalsSectionCache drops warm sections so question writes recompute", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-inv-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    let questionReads = 0;
    let resolved = false;
    const options = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "inv",
      swrTtlMs: 60_000,
      readQuestions: async () => {
        questionReads += 1;
        return resolved
          ? []
          : [{ id: "q-inv", question: "still open?", priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    };
    const first = await maybeBuildProactiveSignalsSection(options);
    assert.ok(first && first.includes("still open?"));
    assert.equal(questionReads, 1);

    // A resolve flips collector output without touching any key input; the
    // storage invalidation must drop the warm section immediately.
    resolved = true;
    invalidateProactiveSignalsSectionCache();
    const second = await maybeBuildProactiveSignalsSection(options);
    assert.equal(questionReads, 2, "post-write call must recompute, not serve the warm section");
    assert.ok(!second || !second.includes("still open?"));
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("memoryDirSources hotCacheEnabled=false bypasses the section cache", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-optout-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    let questionReads = 0;
    const options = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "optout",
      swrTtlMs: 60_000,
      memoryDirSources: [{ dir, hotCacheEnabled: false }],
      readQuestions: async () => {
        questionReads += 1;
        return [{ id: "q-oo", question: "uncached?", priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    };
    await maybeBuildProactiveSignalsSection(options);
    await maybeBuildProactiveSignalsSection(options);
    assert.equal(questionReads, 2, "opted-out store must not serve the section cache");
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a joining caller's own maxWaitMs bounds the shared cold build", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-join-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "join",
      swrTtlMs: 60_000,
      readQuestions: async () => {
        await gate;
        return [{ id: "q-j", question: "slow question", priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    };
    const first = maybeBuildProactiveSignalsSection({ ...base, maxWaitMs: 5_000 });
    // Let the first call register its in-flight build, then join with a
    // 25ms budget — it must not wait out the 5s build.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    const joined = await maybeBuildProactiveSignalsSection({ ...base, maxWaitMs: 25 });
    const elapsed = Date.now() - started;
    release();
    await first;
    assert.equal(joined, null, "joiner past its own budget gets no section");
    assert.ok(elapsed < 1_000, `join waited ${elapsed}ms, past its 25ms budget`);
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("readRecentCommitmentsFromDir marks degraded flights so joiners surface their own failure", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-flight-fail-"));
  try {
    const commitDir = path.join(dir, "commitments", "2026-12-19");
    await mkdir(commitDir, { recursive: true });
    await writeFile(path.join(commitDir, "a-slow.md"), "---\nid: c-a\ncategory: commitment\nstatus: active\n---\nSlow valid commitment\n", "utf8");
    await writeFile(path.join(commitDir, "z-io.md"), "---\nid: c-z\ncategory: commitment\nstatus: active\n---\nBroken read\n", "utf8");

    const baseMemory = (fp: string): MemoryFile => ({
      path: fp,
      content: "Slow valid commitment",
      frontmatter: {
        id: "c-a",
        category: "commitment",
        created: "2026-12-19T12:00:00.000Z",
        updated: "2026-12-19T12:00:00.000Z",
        source: "extraction",
        confidence: 0.9,
        confidenceTier: "explicit",
        tags: [],
        status: "active",
      },
    });
    const failingReader = (fp: string): Promise<MemoryFile | null> => {
      if (fp.endsWith("z-io.md")) {
        // SAFETY: simulating a non-ENOENT fs error; ErrnoException is a superset of Error.
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        return Promise.reject(err);
      }
      // Slow enough that the joiner lands while the scan is still in flight.
      return new Promise((resolve) => setTimeout(() => resolve(baseMemory(fp)), 40));
    };

    let ownerFailedCalls = 0;
    let joinerFailedCalls = 0;
    const owner = readRecentCommitmentsFromDir(dir, Date.now(), undefined, 7, failingReader, "key-1", {
      onFailed: () => { ownerFailedCalls += 1; },
    });
    // Join the same store flight mid-scan: the producer's onFailed only fires
    // for the producing build, so without flight.degraded this joiner would
    // resolve the partial list as a settled read and cache it.
    const joiner = readRecentCommitmentsFromDir(dir, Date.now(), undefined, 7, failingReader, "key-1", {
      onFailed: () => { joinerFailedCalls += 1; },
    });

    // Fail-soft: both callers still receive the partial scan (z-io.md lost to
    // the simulated I/O error) — degradation marks unsettled, not unusable.
    const ownerItems = await owner;
    const joinerItems = await joiner;
    assert.equal(ownerItems.length, 1, "owner serves the surviving partial item");
    assert.equal(joinerItems.length, 1, "joiner serves the same partial read");
    assert.equal(ownerFailedCalls, 1, "exactly one onFailed for the single degraded scan");
    assert.equal(joinerFailedCalls, 1, "joiner of a degraded flight must fire its own onFailed");

    // The degraded scan must not poison the shared flight map or the cache: a
    // healthy reader on the next recall performs a fresh successful scan.
    const goodReader = (fp: string): Promise<MemoryFile | null> =>
      Promise.resolve(baseMemory(fp));
    const recovered = await readRecentCommitmentsFromDir(dir, Date.now(), undefined, 7, goodReader, "key-1");
    assert.equal(recovered.length, 2, "fresh scan after failure returns all valid commitments");
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("readRecentCommitmentsFromDir marks degraded when readMemoryByPath returns null for a regular file", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-null-read-"));
  try {
    const commitDir = path.join(dir, "commitments", "2026-12-19");
    await mkdir(commitDir, { recursive: true });
    await writeFile(path.join(commitDir, "a-good.md"), "---\nid: c-a\ncategory: commitment\nstatus: active\n---\nGood commitment\n", "utf8");
    await writeFile(path.join(commitDir, "z-null.md"), "---\nid: c-z\ncategory: commitment\nstatus: active\n---\nUnreadable commitment\n", "utf8");

    const baseMemory = (fp: string): MemoryFile => ({
      path: fp,
      content: "Good commitment",
      frontmatter: {
        id: "c-a",
        category: "commitment",
        created: "2026-12-19T12:00:00.000Z",
        updated: "2026-12-19T12:00:00.000Z",
        source: "extraction",
        confidence: 0.9,
        confidenceTier: "explicit",
        tags: [],
        status: "active",
      },
    });
    // A null read of a regular file is a transient failure (parse error,
    // transient fs error swallowed by the store), not a legitimate skip:
    // the scan must degrade so the partial list is not cached as settled.
    const nullReader = (fp: string): Promise<MemoryFile | null> =>
      Promise.resolve(fp.endsWith("z-null.md") ? null : baseMemory(fp));

    let failedCalls = 0;
    const items = await readRecentCommitmentsFromDir(dir, Date.now(), undefined, 7, nullReader, "key-null", {
      onFailed: () => { failedCalls += 1; },
    });
    assert.equal(items.length, 1, "fail-soft: the readable commitment still surfaces");
    assert.equal(failedCalls, 1, "null read of a regular file must fire onFailed");

    // Recovery: a healthy reader returns both commitments.
    const goodReader = (fp: string): Promise<MemoryFile | null> =>
      Promise.resolve(baseMemory(fp));
    const recovered = await readRecentCommitmentsFromDir(dir, Date.now(), undefined, 7, goodReader, "key-null");
    assert.equal(recovered.length, 2, "fresh scan after a null read returns all commitments");
  } finally {
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("readRecentCommitmentsFromDir reports onFailed and degrades when the commitments dir cannot be opened", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-opendir-"));
  try {
    const commitDir = path.join(dir, "commitments");
    await mkdir(commitDir, { recursive: true });
    // lstat/realpath on the dir still succeed at 000; only opendir trips EACCES.
    await chmod(commitDir, 0o000);

    let onFailedCalls = 0;
    const items = await readRecentCommitmentsFromDir(dir, Date.now(), undefined, 7, undefined, undefined, {
      onFailed: () => { onFailedCalls += 1; },
    });
    assert.deepEqual(items, [], "unreadable root degrades to an empty fail-soft scan");
    assert.equal(onFailedCalls, 1, "opendir failure must report onFailed instead of silently returning []");
    await chmod(commitDir, 0o700);
  } finally {
    await chmod(path.join(dir, "commitments"), 0o700).catch(() => {});
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("readRecentCommitmentsFromDir reports onFailed and degrades on non-ENOENT root stat errors", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-stat-"));
  try {
    const commitDir = path.join(dir, "commitments");
    await mkdir(commitDir, { recursive: true });
    // lstat(dir/commitments) needs execute on dir — 000 yields EACCES (non-ENOENT).
    await chmod(dir, 0o000);

    let onFailedCalls = 0;
    const items = await readRecentCommitmentsFromDir(dir, Date.now(), undefined, 7, undefined, undefined, {
      onFailed: () => { onFailedCalls += 1; },
    });
    assert.deepEqual(items, [], "unreadable root degrades to an empty fail-soft scan");
    assert.equal(onFailedCalls, 1, "non-ENOENT root stat failure must report onFailed");
    await chmod(dir, 0o700);
  } finally {
    await chmod(dir, 0o700).catch(() => {});
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});
test("invalidateProactiveSignalsSectionCache drops in-flight builds so joiners get post-write output", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-inv-flight-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    let releaseFirst: () => void = () => {};
    let releaseSecond: () => void = () => {};
    const gateFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const gateSecond = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let builds = 0;
    const options = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "inv-flight",
      swrTtlMs: 60_000,
      readQuestions: async () => {
        builds += 1;
        const tag = builds === 1 ? "pre-write" : "post-write";
        await (builds === 1 ? gateFirst : gateSecond);
        return [{ id: `q-${tag}`, question: `${tag} question`, priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    };

    const first = maybeBuildProactiveSignalsSection(options);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(builds, 1, "cold build is in flight");

    // A question write lands mid-build: the in-flight pre-write build must be
    // dropped so later recalls cannot join it and receive its stale section.
    invalidateProactiveSignalsSectionCache();
    const post = maybeBuildProactiveSignalsSection(options);
    for (let i = 0; i < 50 && builds < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(builds, 2, "post-write recall must start a fresh build, not join the dropped flight");

    releaseSecond();
    const postSection = await post;
    assert.ok(postSection && postSection.includes("post-write question"));

    // When the dropped flight finishes, its cleanup must not evict the newer
    // flight's in-flight entry nor publish its pre-write snapshot (epoch guard).
    releaseFirst();
    await first;
    const third = await maybeBuildProactiveSignalsSection(options);
    assert.ok(third && third.includes("post-write question"));
    assert.equal(builds, 2, "post-write section must serve warm without recompute");
  } finally {
    invalidateProactiveSignalsSectionCache();
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("invalidateProactiveSignalsSectionCache completing the older build first does not evict the newer flight", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-inv-flight-older-first-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    const gateFirst = Promise.withResolvers<void>();
    const gateSecond = Promise.withResolvers<void>();
    let builds = 0;
    const options = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "inv-flight-older-first",
      swrTtlMs: 60_000,
      readQuestions: async () => {
        builds += 1;
        const tag = builds === 1 ? "pre-write" : "post-write";
        await (builds === 1 ? gateFirst.promise : gateSecond.promise);
        return [{ id: `q-${tag}`, question: `${tag} question`, priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    };

    const first = maybeBuildProactiveSignalsSection(options);
    // Let the cold build reach its gate (microtasks only; no wall clock).
    for (let i = 0; i < 10 && builds < 1; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(builds, 1, "cold build is in flight");

    // A question write lands mid-build: the in-flight pre-write build must be
    // dropped so later recalls cannot join it and receive its stale section.
    invalidateProactiveSignalsSectionCache();
    const post = maybeBuildProactiveSignalsSection(options);
    for (let i = 0; i < 10 && builds < 2; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(builds, 2, "post-write recall must start a fresh build, not join the dropped flight");

    // The older (dropped) build completes BEFORE the newer one. Its
    // cleanup must not evict the newer flight's in-flight entry, so a
    // caller joining now still receives post-write output.
    gateFirst.resolve();
    await first;
    const joiner = maybeBuildProactiveSignalsSection(options);
    assert.equal(builds, 2, "joiner must join the still-pending newer flight, not recompute");
    gateSecond.resolve();
    const joinerSection = await joiner;
    assert.ok(joinerSection && joinerSection.includes("post-write question"));
    const postSection = await post;
    assert.ok(postSection && postSection.includes("post-write question"));
  } finally {
    invalidateProactiveSignalsSectionCache();
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a stale proactive section stops serving past the 10-minute stale bound", async () => {
  clearProactiveCommitmentsCacheForTest();
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proactive-swr-stale-"));
  try {
    const cfg = parseConfig({ creationMemoryEnabled: true, commitmentLedgerEnabled: true });
    const nowIso = new Date().toISOString();
    let t = Date.now();
    let questionReads = 0;
    const options = {
      enabled: true,
      config: cfg,
      memoryDir: dir,
      namespace: "swr-stale",
      swrTtlMs: 1_000,
      now: () => t,
      readQuestions: async () => {
        questionReads += 1;
        return [{ id: "q-stale", question: `open question ${questionReads}`, priority: 0.9, resolved: false, created: nowIso }];
      },
      listContradictions: async () => ({ pairs: [] }),
    };

    const first = await maybeBuildProactiveSignalsSection(options);
    assert.equal(questionReads, 1);

    // Past the 1s SWR TTL but inside the 10m stale bound: stale serves while a
    // bounded refresh recomputes in the background.
    t += 2_000;
    const second = await maybeBuildProactiveSignalsSection(options);
    assert.equal(second, first, "stale entry serves inside the bound");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(questionReads, 2, "background refresh recomputed once");

    // Past the 10-minute bound the stale entry can no longer serve — a
    // permanently failing refresh must not preserve a section forever.
    t += 11 * 60_000;
    const third = await maybeBuildProactiveSignalsSection(options);
    assert.equal(questionReads, 3, "over-age entry must pay a fresh bounded build");
    assert.ok(third && third.includes("open question 3"));
  } finally {
    invalidateProactiveSignalsSectionCache();
    clearProactiveCommitmentsCacheForTest();
    await rm(dir, { recursive: true, force: true });
  }
});
