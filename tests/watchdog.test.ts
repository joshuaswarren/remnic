import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateWatchdogRules,
  parseStandingWatchdogRegister,
  recordWatchdogBaselineInMarkdown,
  renderWatchdogMarkdownSection,
  resolveWatchdogTarget,
  splitWatchdogMarkdown,
  upsertWatchdogRuleInMarkdown,
  WATCHDOG_MAX_SCAN_BYTES,
} from "@remnic/core/watchdog";
import type { WatchdogRule } from "@remnic/core/types-watchdog";

function rule(overrides: Partial<WatchdogRule> = {}): WatchdogRule {
  return {
    id: "dossier-ledger",
    kind: "mtime",
    target: "state/dossier-ledger.md",
    maxAgeHours: 24,
    status: "active",
    ...overrides,
  };
}

test("register markdown round-trips rules through parse and upsert", () => {
  const { markdown } = upsertWatchdogRuleInMarkdown(null, {
    id: "dossier-ledger",
    kind: "mtime",
    target: "state/dossier-ledger.md",
    maxAgeHours: 24,
    note: "Dossiers vs workbook",
  }, "2026-01-02T00:00:00.000Z");

  const rules = parseStandingWatchdogRegister(markdown);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].id, "dossier-ledger");
  assert.equal(rules[0].kind, "mtime");
  assert.equal(rules[0].target, "state/dossier-ledger.md");
  assert.equal(rules[0].maxAgeHours, 24);
  assert.equal(rules[0].status, "active");
  assert.equal(rules[0].note, "Dossiers vs workbook");

  // Second rule lands alongside; header stays intact.
  const { markdown: two } = upsertWatchdogRuleInMarkdown(markdown, {
    id: "benchmark-ledger",
    kind: "growth",
    target: "ledger/benchmarks.jsonl",
    maxAgeHours: 168,
  }, "2026-01-02T00:00:00.000Z");
  const parsed = splitWatchdogMarkdown(two);
  assert.match(parsed.header, /Standing Obligations/);
  assert.equal(parsed.sections.length, 2);
});

test("upsert preserves growth baselines and drops them on kind change", () => {
  const seeded = `## ledger
kind: growth
target: a.jsonl
maxAgeHours: 24
status: active
lastCount: 40
lastCountAt: 2026-01-01T00:00:00.000Z
`;
  const { rule: kept } = upsertWatchdogRuleInMarkdown(seeded, {
    id: "ledger",
    kind: "growth",
    target: "a.jsonl",
    maxAgeHours: 48,
  }, "2026-01-02T00:00:00.000Z");
  assert.equal(kept.lastCount, 40);
  assert.equal(kept.lastCountAt, "2026-01-01T00:00:00.000Z");

  const { rule: dropped } = upsertWatchdogRuleInMarkdown(seeded, {
    id: "ledger",
    kind: "mtime",
    target: "a.jsonl",
    maxAgeHours: 48,
  }, "2026-01-02T00:00:00.000Z");
  assert.equal(dropped.lastCount, undefined);
  assert.equal(dropped.lastCountAt, undefined);
});

test("parse preserves a missing lastCountAt instead of resetting the stall clock", () => {
  // A hand-edited register entry can carry lastCount without lastCountAt.
  // Parsing must keep it missing so the next scan re-baselines — stamping
  // `now` on every read would hide a genuinely stalled rule forever.
  const seeded = `## ledger
kind: growth
target: a.jsonl
maxAgeHours: 24
status: active
lastCount: 40
`;
  const [parsed] = parseStandingWatchdogRegister(seeded);
  assert.equal(parsed.lastCount, 40);
  assert.equal(parsed.lastCountAt, undefined);

  // The write path repairs it: an upsert preserves the stored count and
  // stamps the timestamp it was missing.
  const { rule: upserted } = upsertWatchdogRuleInMarkdown(seeded, {
    id: "ledger",
    kind: "growth",
    target: "a.jsonl",
    maxAgeHours: 24,
  }, "2026-01-02T00:00:00.000Z");
  assert.equal(upserted.lastCount, 40);
  assert.equal(upserted.lastCountAt, "2026-01-02T00:00:00.000Z");
});

test("upsert rejects invalid input instead of writing a dead rule", () => {
  assert.throws(() => upsertWatchdogRuleInMarkdown(null, {
    id: "x",
    kind: "mtime",
    target: "f.md",
    maxAgeHours: 0,
  }, "2026-01-02T00:00:00.000Z"));
  assert.throws(() => upsertWatchdogRuleInMarkdown(null, {
    id: "x",
    kind: "mtime",
    target: "   ",
    maxAgeHours: 4,
  }, "2026-01-02T00:00:00.000Z"));
});

test("recordWatchdogBaselineInMarkdown writes only the baseline fields", () => {
  const seeded = `## ledger
kind: growth
target: a.jsonl
maxAgeHours: 24
status: active
note: keep me
`;
  const next = recordWatchdogBaselineInMarkdown(seeded, "ledger", 41, "2026-01-02T03:00:00.000Z");
  assert.ok(next);
  const [parsed] = parseStandingWatchdogRegister(next);
  assert.equal(parsed.lastCount, 41);
  assert.equal(parsed.lastCountAt, "2026-01-02T03:00:00.000Z");
  assert.equal(parsed.note, "keep me");

  // Non-growth and unknown ids return null without touching the document.
  assert.equal(recordWatchdogBaselineInMarkdown(seeded, "nope", 1, "2026-01-02T03:00:00.000Z"), null);
  const mtimeSeeded = seeded.replace("kind: growth", "kind: mtime");
  assert.equal(recordWatchdogBaselineInMarkdown(mtimeSeeded, "ledger", 1, "2026-01-02T03:00:00.000Z"), null);
});

test("mtime rules report overdue only outside the window", async () => {
  const now = new Date("2026-01-02T12:00:00.000Z");
  const statFile = async (filePath: string) => {
    const ageHours = filePath.includes("fresh") ? 1 : 30;
    return {
      mtimeMs: now.getTime() - ageHours * 3600_000,
      size: 10,
      isFile: () => true,
    };
  };
  const { report, baselineUpdates } = await evaluateWatchdogRules(
    [rule({ id: "stale", target: "old.md" }), rule({ id: "ok", target: "fresh.md" })],
    { now, memoryDir: "/mem", statFile: statFile },
  );
  assert.equal(report.rulesChecked, 2);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].ruleId, "stale");
  assert.equal(report.findings[0].reason, "mtime-overdue");
  assert.deepEqual(baselineUpdates, []);
});

test("missing, non-file, and unreadable targets each report a finding", async () => {
  const now = new Date("2026-01-02T12:00:00.000Z");
  const statFile = async (filePath: string) => {
    if (filePath.includes("missing")) {
      const err = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      err.code = "ENOENT";
      throw err;
    }
    if (filePath.includes("dir-target")) {
      return { mtimeMs: now.getTime(), size: 0, isFile: () => false };
    }
    throw new Error("EACCES");
  };
  const { report } = await evaluateWatchdogRules(
    [
      rule({ id: "gone", target: "missing.md" }),
      rule({ id: "dir", target: "dir-target" }),
      rule({ id: "denied", target: "denied.md" }),
    ],
    { now, memoryDir: "/mem", statFile: statFile },
  );
  assert.deepEqual(report.findings.map((f) => [f.ruleId, f.reason]), [
    ["gone", "missing"],
    ["dir", "unreadable"],
    ["denied", "unreadable"],
  ]);
});

test("growth rules flag stalled row counts and roll the baseline forward", async () => {
  const now = new Date("2026-01-02T12:00:00.000Z");
  const baselineAt = "2026-01-01T00:00:00.000Z"; // 36h before now, > 24h window
  const statFile = async () => ({ mtimeMs: now.getTime(), size: 100, isFile: () => true });
  const readFileBytes = async (filePath: string) =>
    Buffer.from(filePath.includes("grown") ? "a\nb\nc\nd\n" : "a\nb\nc\n");

  const { report, baselineUpdates } = await evaluateWatchdogRules(
    [
      rule({
        id: "stalled",
        kind: "growth",
        target: "flat.jsonl",
        lastCount: 3,
        lastCountAt: baselineAt,
      }),
      rule({
        id: "grown",
        kind: "growth",
        target: "grown.jsonl",
        lastCount: 3,
        lastCountAt: baselineAt,
      }),
      rule({ id: "unseeded", kind: "growth", target: "flat.jsonl" }),
    ],
    { now, memoryDir: "/mem", statFile: statFile, readFileBytes: readFileBytes },
  );

  // stalled → finding; grown + unseeded → baseline writes only.
  assert.deepEqual(report.findings.map((f) => f.ruleId), ["stalled"]);
  assert.equal(report.findings[0].reason, "growth-stalled");
  assert.deepEqual(
    baselineUpdates.map((u) => [u.id, u.lastCount]),
    [
      ["grown", 4],
      ["unseeded", 3],
    ],
  );
});

test("growth rules re-baseline on a shrunk target instead of reporting stalled", async () => {
  const now = new Date("2026-01-02T12:00:00.000Z");
  const baselineAt = "2026-01-01T00:00:00.000Z"; // 36h before now, > 24h window
  const statFile = async () => ({ mtimeMs: now.getTime(), size: 100, isFile: () => true });
  // Log rotation / truncation / atomic rewrite: the file now has fewer rows
  // than the recorded high-water mark.
  const readFileBytes = async () => Buffer.from("a\nb\n");

  const { report, baselineUpdates } = await evaluateWatchdogRules(
    [
      rule({
        id: "rotated",
        kind: "growth",
        target: "rotated.jsonl",
        lastCount: 40,
        lastCountAt: baselineAt,
      }),
    ],
    { now, memoryDir: "/mem", statFile: statFile, readFileBytes: readFileBytes },
  );

  assert.deepEqual(report.findings, []);
  assert.deepEqual(
    baselineUpdates.map((u) => [u.id, u.lastCount]),
    [["rotated", 2]],
  );
});

test("recordWatchdogBaselineInMarkdown matches normalized section titles", () => {
  // A hand-edited heading can carry extra whitespace; parse/upsert normalize
  // it via normalizeField, so the baseline write must too — otherwise the
  // update is silently dropped and the rule re-baselines every scan.
  const seeded = `## my  rule
kind: growth
target: a.jsonl
maxAgeHours: 24
status: active
`;
  const next = recordWatchdogBaselineInMarkdown(seeded, "my rule", 7, "2026-01-02T03:00:00.000Z");
  assert.ok(next);
  const [parsed] = parseStandingWatchdogRegister(next);
  assert.equal(parsed.id, "my rule");
  assert.equal(parsed.lastCount, 7);
  assert.equal(parsed.lastCountAt, "2026-01-02T03:00:00.000Z");
});

test("oversize growth targets report unreadable instead of reading", async () => {
  const now = new Date("2026-01-02T12:00:00.000Z");
  let reads = 0;
  const { report } = await evaluateWatchdogRules(
    [rule({ id: "huge", kind: "growth", target: "huge.jsonl" })],
    {
      now,
      memoryDir: "/mem",
      statFile: (async () => ({
        mtimeMs: now.getTime(),
        size: WATCHDOG_MAX_SCAN_BYTES + 1,
        isFile: () => true,
      })),
      readFileBytes: (async () => {
        reads += 1;
        return Buffer.alloc(0);
      }),
    },
  );
  assert.equal(reads, 0);
  assert.equal(report.findings[0].reason, "unreadable");
});

test("paused and retired rules are skipped entirely", async () => {
  let stats = 0;
  const { report } = await evaluateWatchdogRules(
    [rule({ status: "paused" }), rule({ id: "r2", status: "retired" })],
    {
      now: new Date("2026-01-02T12:00:00.000Z"),
      memoryDir: "/mem",
      statFile: (async () => {
        stats += 1;
        throw new Error("should not run");
      }),
    },
  );
  assert.equal(stats, 0);
  assert.equal(report.rulesChecked, 0);
  assert.deepEqual(report.findings, []);
});

test("resolveWatchdogTarget keeps absolutes and joins relatives to memoryDir", () => {
  assert.equal(resolveWatchdogTarget("/abs/file.md", "/mem"), "/abs/file.md");
  assert.equal(resolveWatchdogTarget("rel/file.md", "/mem"), "/mem/rel/file.md");
});

test("renderWatchdogMarkdownSection renders quiet, fresh, and overdue states", () => {
  assert.equal(renderWatchdogMarkdownSection({ generatedAt: "", rulesChecked: 0, findings: [] }), "");
  assert.match(
    renderWatchdogMarkdownSection({ generatedAt: "", rulesChecked: 3, findings: [] }),
    /All 3 standing checks fresh/,
  );
  const overdue = renderWatchdogMarkdownSection({
    generatedAt: "",
    rulesChecked: 1,
    findings: [
      { ruleId: "x", kind: "mtime", target: "t", reason: "mtime-overdue", detail: "x: 30h ago" },
    ],
  });
  assert.match(overdue, /## Watchdog — 1 overdue/);
  assert.match(overdue, /\*\*mtime-overdue\*\* — x: 30h ago/);
});
