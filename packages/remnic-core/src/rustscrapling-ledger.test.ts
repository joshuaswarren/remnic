import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  RUSTSCRAPLING_LEDGER_CONNECTOR,
  buildRustScraplingMemoryWrite,
  computeRustScraplingCommitHash,
  formatRustScraplingSnapshotContent,
  ingestRustScraplingLedger,
  parseSha256Hex,
  readRustScraplingCommitLog,
  readRustScraplingSnapshot,
  sha256Digest,
  verifyRustScraplingLedgerTarget,
  type RustScraplingLedgerCommit,
  type RustScraplingLedgerSnapshot,
  type RustScraplingLedgerTarget,
} from "./rustscrapling-ledger.js";
import { StorageManager } from "./storage.js";

async function createFixtureStore(
  entries: Array<{
    target: string;
    url: string;
    commits: Array<{
      fetchedAtIso: string;
      fetchedAtUnixMs: number;
      snapshot: RustScraplingLedgerSnapshot;
      rawHtml?: string;
      selector?: string | null;
      section?: string | null;
    }>;
  }>,
): Promise<string> {
  const storeDir = await mkdtemp(path.join(os.tmpdir(), "remnic-rscr-ledger-"));
  await mkdir(path.join(storeDir, "logs"), { recursive: true });
  await mkdir(path.join(storeDir, "objects"), { recursive: true });

  const targets: RustScraplingLedgerTarget[] = [];

  for (const entry of entries) {
    let parentHash: string | null = null;
    let headContentHash: string | null = null;
    const commitLines: string[] = [];

    for (let i = 0; i < entry.commits.length; i++) {
      const item = entry.commits[i]!;
      const rev = i + 1;
      const objBytes = Buffer.from(JSON.stringify(item.snapshot), "utf8");
      const contentHash = sha256Digest(objBytes);
      const contentHex = parseSha256Hex(contentHash);
      assert.ok(contentHex);
      await writeFile(path.join(storeDir, "objects", `${contentHex}.json`), objBytes);

      const rawHtmlHash = sha256Digest(item.rawHtml ?? `<html><body>rev ${rev}</body></html>`);
      const draft: RustScraplingLedgerCommit = {
        schema_version: 1,
        rev,
        target: entry.target,
        url: entry.url,
        final_url: entry.url,
        parent_hash: parentHash,
        content_hash: contentHash,
        raw_html_hash: rawHtmlHash,
        commit_hash: "",
        fetched_at_unix_ms: item.fetchedAtUnixMs,
        fetched_at_iso: item.fetchedAtIso,
        http_status: 200,
        fetch_tier: "http",
        selector: item.selector ?? null,
        section: item.section ?? null,
        selector_status: item.selector ? "matched" : "none",
        healed: false,
        heal_score: null,
        heal_confidence: null,
        relocated_dom_path: null,
        summary: {
          headings: item.snapshot.headings?.length ?? 0,
          blocks: item.snapshot.blocks?.length ?? 0,
          tables: item.snapshot.tables?.length ?? 0,
        },
      };
      draft.commit_hash = computeRustScraplingCommitHash(draft);
      parentHash = draft.commit_hash;
      headContentHash = contentHash;
      commitLines.push(JSON.stringify(draft));
    }

    if (commitLines.length > 0) {
      await writeFile(
        path.join(storeDir, "logs", `${entry.target}.jsonl`),
        `${commitLines.join("\n")}\n`,
        "utf8",
      );
    }

    const firstMs = entry.commits[0]?.fetchedAtUnixMs ?? 1700000000000;
    const lastMs = entry.commits[entry.commits.length - 1]?.fetchedAtUnixMs ?? firstMs;
    targets.push({
      name: entry.target,
      url: entry.url,
      selector: entry.commits[0]?.selector ?? null,
      section: entry.commits[0]?.section ?? null,
      created_at_unix_ms: firstMs,
      updated_at_unix_ms: lastMs,
      head_rev: entry.commits.length,
      head_commit_hash: parentHash,
      head_content_hash: headContentHash,
      adaptive_fingerprint: null,
    });
  }

  await writeFile(
    path.join(storeDir, "targets.json"),
    JSON.stringify({ schema_version: 1, targets }, null, 2),
    "utf8",
  );

  return storeDir;
}

test("computeRustScraplingCommitHash matches RustScrapling v0.2.0 test vector", () => {
  const commit: RustScraplingLedgerCommit = {
    schema_version: 1,
    rev: 1,
    target: "demo-spec",
    url: "http://127.0.0.1:34237/spec",
    final_url: "http://127.0.0.1:34237/spec",
    parent_hash: null,
    content_hash:
      "sha256:2c53837834e6676888bfd9541830add3b801dda6d938ee5924f6b55df7231c31",
    raw_html_hash:
      "sha256:f5b3a824a9c132be4c06a44ca413a94458a1cf1853ee3030924bedaaac7e5169",
    commit_hash:
      "sha256:7e83d5e855535f75b839321fb12bb4738ffab9ab23f5795a57e2a07b2c0c32cc",
    fetched_at_unix_ms: 1797126122321,
    fetched_at_iso: "2026-12-13T01:42:02Z",
    http_status: 200,
    fetch_tier: "http",
    selector: null,
    section: null,
    selector_status: "none",
    healed: false,
  };
  assert.equal(computeRustScraplingCommitHash(commit), commit.commit_hash);
});

test("verifyRustScraplingLedgerTarget validates multi-revision parent chains", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "api-docs",
      url: "https://example.com/docs/api",
      commits: [
        {
          fetchedAtIso: "2026-12-10T12:00:00Z",
          fetchedAtUnixMs: 1796904000000,
          snapshot: {
            schema_version: 1,
            title: "API v1",
            headings: [{ level: 1, title: "API v1" }],
            blocks: [{ section_title: "Rate Limits", text: "100 requests per minute." }],
            tables: [],
          },
        },
        {
          fetchedAtIso: "2026-12-12T12:00:00Z",
          fetchedAtUnixMs: 1797076800000,
          snapshot: {
            schema_version: 1,
            title: "API v2",
            headings: [{ level: 1, title: "API v2" }],
            blocks: [{ section_title: "Rate Limits", text: "250 requests per minute." }],
            tables: [],
          },
        },
      ],
    },
  ]);

  try {
    const res = await verifyRustScraplingLedgerTarget(storeDir, "api-docs");
    assert.equal(res.verified, true);
    assert.equal(res.checkedCommits, 2);
    assert.equal(res.headRev, 2);
    assert.equal(res.issues.length, 0);
    assert.equal(res.commits[1]?.parent_hash, res.commits[0]?.commit_hash);
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("verifyRustScraplingLedgerTarget fails closed on tampered object, broken chain, or traversal name", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "pricing",
      url: "https://example.com/pricing",
      commits: [
        {
          fetchedAtIso: "2026-12-12T08:00:00Z",
          fetchedAtUnixMs: 1797062400000,
          snapshot: {
            schema_version: 1,
            title: "Pricing",
            blocks: [{ text: "Starter plan is $20/mo." }],
            tables: [],
          },
        },
      ],
    },
  ]);

  try {
    const traversal = await verifyRustScraplingLedgerTarget(storeDir, "../etc");
    assert.equal(traversal.verified, false);
    assert.match(traversal.issues[0] ?? "", /Invalid RustScrapling ledger target name/);

    // Tamper with content object on disk
    const initial = await verifyRustScraplingLedgerTarget(storeDir, "pricing");
    assert.equal(initial.verified, true);
    const hex = parseSha256Hex(initial.commits[0]!.content_hash)!;
    await writeFile(
      path.join(storeDir, "objects", `${hex}.json`),
      JSON.stringify({ schema_version: 1, title: "Tampered", blocks: [] }),
      "utf8",
    );

    const tampered = await verifyRustScraplingLedgerTarget(storeDir, "pricing");
    assert.equal(tampered.verified, false);
    assert.match(tampered.issues.join("\n"), /content object hash mismatch/);
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("ingestRustScraplingLedger writes verified provenance into StorageManager and dedupes re-runs", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "release-notes",
      url: "https://example.com/releases/v2",
      commits: [
        {
          fetchedAtIso: "2026-12-11T09:00:00Z",
          fetchedAtUnixMs: 1796979600000,
          snapshot: {
            schema_version: 1,
            title: "Release v2.0",
            blocks: [{ section_title: "Highlights", text: "Initial release." }],
            tables: [],
          },
        },
        {
          fetchedAtIso: "2026-12-12T15:30:00.000Z",
          fetchedAtUnixMs: 1797089400000,
          selector: "main.release",
          snapshot: {
            schema_version: 1,
            title: "Release v2.1",
            blocks: [
              {
                section_title: "Highlights",
                text: "Added SHA-256 semantic provenance ledger.",
              },
            ],
            tables: [
              {
                caption: "Benchmarks",
                headers: ["Metric", "Value"],
                rows: [["Latency", "12ms"]],
              },
            ],
          },
        },
      ],
    },
    {
      target: "unfetched-watch",
      url: "https://example.com/pending",
      commits: [],
    },
  ]);

  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-rscr-mem-"));
  const storage = new StorageManager(memoryDir);

  try {
    // Dry run plans without writing
    const dry = await ingestRustScraplingLedger(storage, {
      storeDir,
      dryRun: true,
    });
    assert.equal(dry.errors.length, 0);
    assert.equal(dry.ingested.length, 1);
    assert.equal(dry.ingested[0]?.rev, 2);
    assert.equal(dry.ingested[0]?.memoryId, undefined);
    assert.equal(dry.skipped.length, 1);
    assert.equal(dry.skipped[0]?.target, "unfetched-watch");

    // Live run ingests head revision with full provenance
    const first = await ingestRustScraplingLedger(storage, {
      storeDir,
      tags: ["research"],
    });
    assert.equal(first.errors.length, 0);
    assert.equal(first.ingested.length, 1);
    assert.equal(first.ingested[0]?.skippedDuplicate, false);
    assert.ok(first.ingested[0]?.memoryId);

    const written = await storage.getMemoryById(first.ingested[0]!.memoryId!);
    assert.ok(written);
    assert.equal(written.frontmatter.source, RUSTSCRAPLING_LEDGER_CONNECTOR);
    assert.equal(written.frontmatter.sourceConnector, RUSTSCRAPLING_LEDGER_CONNECTOR);
    assert.equal(written.frontmatter.provenance, "verified");
    assert.equal(written.frontmatter.observedAt, "2026-12-12T15:30:00.000Z");
    assert.equal(written.frontmatter.valid_at, "2026-12-12T15:30:00.000Z");
    assert.equal(
      written.frontmatter.structuredAttributes?.source_url,
      "https://example.com/releases/v2",
    );
    assert.equal(
      written.frontmatter.structuredAttributes?.content_hash,
      first.ingested[0]!.contentHash,
    );
    assert.equal(
      written.frontmatter.structuredAttributes?.commit_hash,
      first.ingested[0]!.commitHash,
    );
    assert.equal(
      written.frontmatter.structuredAttributes?.captured_at,
      "2026-12-12T15:30:00.000Z",
    );
    assert.equal(written.frontmatter.structuredAttributes?.ledger_rev, "2");
    assert.ok(written.frontmatter.tags.includes("rustscrapling-ledger"));
    assert.ok(written.frontmatter.tags.includes("web-provenance"));
    assert.ok(written.frontmatter.tags.includes("research"));
    assert.match(written.content, /Added SHA-256 semantic provenance ledger/);
    assert.match(written.content, /\| Latency \| 12ms \|/);

    // Re-run is idempotent: head commit already in fact hash index
    const second = await ingestRustScraplingLedger(storage, { storeDir });
    assert.equal(second.errors.length, 0);
    assert.equal(second.ingested.length, 1);
    assert.equal(second.ingested[0]?.skippedDuplicate, true);
    assert.equal(second.ingested[0]?.memoryId, undefined);

    // mode: "all" ingests rev 1 while skipping already-ingested rev 2
    const allMode = await ingestRustScraplingLedger(storage, {
      storeDir,
      targets: ["release-notes"],
      mode: "all",
    });
    assert.equal(allMode.errors.length, 0);
    assert.equal(allMode.ingested.length, 2);
    assert.equal(allMode.ingested[0]?.rev, 1);
    assert.equal(allMode.ingested[0]?.skippedDuplicate, false);
    assert.ok(allMode.ingested[0]?.memoryId);
    assert.equal(allMode.ingested[1]?.rev, 2);
    assert.equal(allMode.ingested[1]?.skippedDuplicate, true);
  } finally {
    await rm(storeDir, { recursive: true, force: true });
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("ingestRustScraplingLedger refuses tampered targets and reports missing requested targets", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "broken-target",
      url: "https://example.com/broken",
      commits: [
        {
          fetchedAtIso: "2026-12-12T10:00:00Z",
          fetchedAtUnixMs: 1797069600000,
          snapshot: {
            schema_version: 1,
            title: "Original",
            blocks: [{ text: "Original verified text." }],
          },
        },
      ],
    },
  ]);

  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-rscr-bad-"));
  const storage = new StorageManager(memoryDir);

  try {
    // Tamper log commit_hash
    const logPath = path.join(storeDir, "logs", "broken-target.jsonl");
    const raw = await verifyRustScraplingLedgerTarget(storeDir, "broken-target");
    const badCommit = { ...raw.commits[0]!, commit_hash: sha256Digest("forged") };
    await writeFile(logPath, `${JSON.stringify(badCommit)}\n`, "utf8");

    const res = await ingestRustScraplingLedger(storage, {
      storeDir,
      targets: ["broken-target", "does-not-exist"],
    });
    assert.equal(res.ingested.length, 0);
    assert.equal(res.errors.length, 2);
    assert.ok(res.errors.some((e) => e.target === "broken-target"));
    assert.ok(res.errors.some((e) => e.target === "does-not-exist"));
  } finally {
    await rm(storeDir, { recursive: true, force: true });
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("formatRustScraplingSnapshotContent respects maxBodyChars and buildRustScraplingMemoryWrite sets unverified when requested", () => {
  const commit: RustScraplingLedgerCommit = {
    schema_version: 1,
    rev: 1,
    target: "long-doc",
    url: "https://example.com/long",
    final_url: "https://example.com/long",
    parent_hash: null,
    content_hash: sha256Digest("payload"),
    raw_html_hash: sha256Digest("<html></html>"),
    commit_hash: sha256Digest("commit"),
    fetched_at_unix_ms: 1797069600000,
    fetched_at_iso: "2026-12-12T10:00:00Z",
    http_status: 200,
    fetch_tier: "http",
    selector: null,
    section: "overview",
    selector_status: "none",
    healed: false,
  };
  const snapshot: RustScraplingLedgerSnapshot = {
    schema_version: 1,
    title: "Long Spec",
    blocks: [{ section_title: "Overview", text: "A".repeat(500) }],
  };

  const compact = formatRustScraplingSnapshotContent(commit, snapshot, 160);
  assert.ok(compact.length <= 160);
  assert.ok(compact.endsWith("…"));

  const built = buildRustScraplingMemoryWrite(commit, snapshot, {
    verified: false,
    maxBodyChars: 200,
  });
  assert.equal(built.extras.provenance, "unverified");
  assert.equal(built.envelope.structuredAttributes?.section, "overview");
});

test("symlink escape from the ledger store fails closed", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "escape-spec",
      url: "http://127.0.0.1:34238/spec",
      commits: [
        {
          fetchedAtIso: "2026-12-12T10:00:00Z",
          fetchedAtUnixMs: 1797069600000,
          snapshot: { schema_version: 1, title: "Escape", blocks: [] },
        },
      ],
    },
  ]);
  try {
    const outside = await mkdtemp(path.join(os.tmpdir(), "remnic-rscr-outside-"));
    const secret = path.join(outside, "secret.json");
    const secretBytes = Buffer.from(JSON.stringify({
      schema_version: 1,
      title: "Stolen",
      blocks: [{ section_title: "S", text: "outside the store" }],
    }), "utf8");
    await writeFile(secret, secretBytes);
    const hex = parseSha256Hex(sha256Digest(secretBytes));
    assert.ok(hex);
    // Symlink the store's object file at the outside secret.
    await symlink(secret, path.join(storeDir, "objects", `${hex}.json`));

    const tamperedLog = path.join(storeDir, "logs", "escape-spec.jsonl");
    const lines = (await readFile(tamperedLog, "utf8")).trim().split("\n");
    // SAFETY: the fixture wrote this line as a RustScraplingLedgerCommit;
    // the test tampered fields need the named type to compile.
    const commit = JSON.parse(lines[0]!) as RustScraplingLedgerCommit;
    commit.content_hash = sha256Digest(secretBytes);
    await writeFile(tamperedLog, `${JSON.stringify(commit)}\n`, "utf8");

    const verification = await verifyRustScraplingLedgerTarget(storeDir, "escape-spec");
    assert.equal(verification.verified, false);
    assert.ok(
      verification.issues.some((i) => i.includes("outside ledger store")),
      `expected symlink refusal, got: ${JSON.stringify(verification.issues)}`,
    );

    const ingest = await ingestRustScraplingLedger(new StorageManager(path.join(storeDir, "storage")), {
      storeDir,
      targets: ["escape-spec"],
      dryRun: true,
    });
    assert.equal(ingest.ingested.filter((e) => !e.skippedDuplicate).length, 0);
    assert.ok(ingest.errors.length > 0);
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("fetched_at_iso disagreement with the hash-covered unix value is rejected", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "tamper-clock",
      url: "http://127.0.0.1:34239/spec",
      commits: [
        {
          fetchedAtIso: "2026-12-12T10:00:00Z",
          fetchedAtUnixMs: 1797069600000,
          snapshot: { schema_version: 1, title: "Clock", blocks: [] },
        },
      ],
    },
  ]);
  try {
    // fetched_at_iso is NOT covered by the commit hash: rewrite it alone.
    const logPath = path.join(storeDir, "logs", "tamper-clock.jsonl");
    const lines = (await readFile(logPath, "utf8")).trim().split("\n");
    // SAFETY: the fixture wrote this line as a RustScraplingLedgerCommit;
    // the test tampered fields need the named type to compile.
    const commit = JSON.parse(lines[0]!) as RustScraplingLedgerCommit;
    commit.fetched_at_iso = "2020-01-01T00:00:00Z";
    await writeFile(logPath, `${JSON.stringify(commit)}\n`, "utf8");

    const verification = await verifyRustScraplingLedgerTarget(storeDir, "tamper-clock");
    assert.equal(verification.verified, false);
    assert.ok(
      verification.issues.some((i) => i.includes("does not match hash-covered fetched_at_unix_ms")),
      `expected timestamp issue, got: ${JSON.stringify(verification.issues)}`,
    );

    const ingest = await ingestRustScraplingLedger(new StorageManager(path.join(storeDir, "storage")), {
      storeDir,
      targets: ["tamper-clock"],
      dryRun: true,
    });
    assert.equal(ingest.ingested.length, 0);
    assert.ok(
      ingest.errors.some((e) => e.issues.some((i) => i.includes("fetched_at_iso"))),
      `expected timestamp rejection, got: ${JSON.stringify(ingest.errors)}`,
    );
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("ingested envelope timestamps come from the hash-covered unix value", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "derived-clock",
      url: "http://127.0.0.1:34240/spec",
      commits: [
        {
          fetchedAtIso: "2026-12-12T10:00:00Z",
          fetchedAtUnixMs: 1797069600000,
          snapshot: { schema_version: 1, title: "Derived", blocks: [] },
        },
      ],
    },
  ]);
  try {
    const commitLines = (await readFile(path.join(storeDir, "logs", "derived-clock.jsonl"), "utf8"))
      .trim()
      .split("\n");
    // SAFETY: the fixture wrote this log line and object as the named ledger
    // types; the test reads them back to assert derived-timestamp behavior.
    const commit = JSON.parse(commitLines[0]!) as RustScraplingLedgerCommit;
    const snapshotRaw = JSON.parse(
      await readFile(
        path.join(storeDir, "objects", `${parseSha256Hex(commit.content_hash)}.json`),
        "utf8",
      ),
    );
    // SAFETY: the fixture wrote this object as RustScraplingLedgerSnapshot;
    // the cast names the shape the test then asserts against.
    const snapshot = snapshotRaw as RustScraplingLedgerSnapshot;
    const built = buildRustScraplingMemoryWrite(commit, snapshot, { verified: true });
    assert.equal(built.envelope.validAt, "2026-12-12T10:00:00.000Z");
        assert.equal(built.extras.sources?.[0]?.observedAt, "2026-12-12T10:00:00.000Z");
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("truncated log is refused against the targets.json manifest head", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "truncated-log",
      url: "http://127.0.0.1:34241/spec",
      commits: [
        {
          fetchedAtIso: "2026-12-12T10:00:00Z",
          fetchedAtUnixMs: 1797069600000,
          snapshot: { schema_version: 1, title: "One", blocks: [] },
        },
        {
          fetchedAtIso: "2026-12-12T10:05:00Z",
          fetchedAtUnixMs: 1797069900000,
          snapshot: { schema_version: 1, title: "Two", blocks: [] },
        },
      ],
    },
  ]);
  try {
    // Drop the final revision; the manifest still advertises r2 as head.
    const logPath = path.join(storeDir, "logs", "truncated-log.jsonl");
    const lines = (await readFile(logPath, "utf8")).trim().split("\n");
    assert.equal(lines.length, 2);
    await writeFile(logPath, `${lines[0]}\n`, "utf8");

    // The remaining prefix verifies internally — only the manifest catches it.
    const verification = await verifyRustScraplingLedgerTarget(storeDir, "truncated-log");
    assert.equal(verification.verified, true);

    for (const verify of [true, false]) {
      const ingest = await ingestRustScraplingLedger(new StorageManager(path.join(storeDir, "storage")), {
        storeDir,
        targets: ["truncated-log"],
        mode: "all",
        verify,
      });
      assert.equal(ingest.ingested.length, 0);
      assert.ok(
        ingest.errors.some((e) => e.issues.some((i) => i.includes("truncated or stale log"))),
        `verify=${verify}: expected manifest refusal, got: ${JSON.stringify(ingest.errors)}`,
      );
    }
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("whole-second ISO text against an ms-bearing unix value still verifies", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "second-precision",
      url: "http://127.0.0.1:34242/spec",
      commits: [
        {
          // The RustScrapling v0.2.0 vector form: ISO has whole-second
          // precision while the hash-covered unix value carries milliseconds.
          fetchedAtIso: "2026-12-13T01:42:02Z",
          fetchedAtUnixMs: 1797126122321,
          snapshot: { schema_version: 1, title: "Precision", blocks: [] },
        },
      ],
    },
  ]);
  try {
    const verification = await verifyRustScraplingLedgerTarget(storeDir, "second-precision");
    assert.equal(verification.verified, true);
    const ingest = await ingestRustScraplingLedger(new StorageManager(path.join(storeDir, "storage")), {
      storeDir,
      targets: ["second-precision"],
      dryRun: true,
    });
    assert.equal(ingest.errors.length, 0);
    assert.equal(ingest.ingested.length, 1);
    // persisted timestamps still derive from the hash-covered ms value
    assert.equal(ingest.ingested[0]?.capturedAt, "2026-12-13T01:42:02.321Z");
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("whole-second ISO text against an ms-bearing unix value still verifies", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "second-precision",
      url: "http://127.0.0.1:34242/spec",
      commits: [
        {
          // The RustScrapling v0.2.0 vector form: ISO has whole-second
          // precision while the hash-covered unix value carries milliseconds.
          fetchedAtIso: "2026-12-13T01:42:02Z",
          fetchedAtUnixMs: 1797126122321,
          snapshot: { schema_version: 1, title: "Precision", blocks: [] },
        },
      ],
    },
  ]);
  try {
    const verification = await verifyRustScraplingLedgerTarget(storeDir, "second-precision");
    assert.equal(verification.verified, true);
    const ingest = await ingestRustScraplingLedger(new StorageManager(path.join(storeDir, "storage")), {
      storeDir,
      targets: ["second-precision"],
      dryRun: true,
    });
    assert.equal(ingest.errors.length, 0);
    assert.equal(ingest.ingested.length, 1);
    // persisted timestamps still derive from the hash-covered ms value
    assert.equal(ingest.ingested[0]?.capturedAt, "2026-12-13T01:42:02.321Z");
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("manifest-advertised head over an empty log records an error instead of throwing", async () => {
  const storeDir = await mkdtemp(path.join(os.tmpdir(), "rs-ledger-empty-log-"));
  try {
    // Empty JSONL, manifest still advertising a head: truncated log.
    await mkdir(path.join(storeDir, "logs"), { recursive: true });
    await writeFile(path.join(storeDir, "logs", "emptied.jsonl"), "", "utf8");
    await writeFile(
      path.join(storeDir, "targets.json"),
      JSON.stringify({
        schema_version: 1,
        targets: [
          {
            name: "emptied",
            url: "http://127.0.0.1:34237/emptied",
            selector: null,
            section: null,
            created_at_unix_ms: 1700000000000,
            updated_at_unix_ms: 1700000000000,
            head_rev: 3,
            head_commit_hash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
            head_content_hash: null,
            adaptive_fingerprint: null,
          },
        ],
      }),
      "utf8",
    );
    const ingest = await ingestRustScraplingLedger(new StorageManager(path.join(storeDir, "storage")), {
      storeDir,
      targets: ["emptied"],
      dryRun: true,
    });
    assert.equal(ingest.ingested.length, 0);
    assert.equal(ingest.errors.length, 1);
    assert.match(ingest.errors[0]?.issues[0] ?? "", /log is empty/);
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("fractional unix milliseconds are rejected during verification", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "fractional-ms",
      url: "http://127.0.0.1:34239/spec",
      commits: [
        {
          fetchedAtIso: "2026-12-13T01:42:02.3215Z",
          fetchedAtUnixMs: 1797126122321.5,
          snapshot: { schema_version: 1, title: "Fractional", blocks: [] },
        },
      ],
    },
  ]);
  try {
    const verification = await verifyRustScraplingLedgerTarget(storeDir, "fractional-ms");
    assert.equal(verification.verified, false);
    assert.ok(verification.issues.some((i) => /fetched_at_iso/.test(i)));
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("unverified writes index the suffixed dedup key so a verified rerun re-ingests", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "dedup-key-spec",
      url: "http://127.0.0.1:34240/spec",
      commits: [
        {
          fetchedAtIso: "2026-12-13T01:42:02.321Z",
          fetchedAtUnixMs: 1797126122321,
          snapshot: { schema_version: 1, title: "Dedup", blocks: [] },
        },
      ],
    },
  ]);
  try {
    const storage = new StorageManager(path.join(storeDir, "storage"));
    const unverified = await ingestRustScraplingLedger(storage, {
      storeDir,
      targets: ["dedup-key-spec"],
      verify: false,
      dryRun: true,
    });
    assert.equal(unverified.ingested.length, 1);
    assert.equal(unverified.ingested[0]?.skippedDuplicate, false);
    const commits = await readRustScraplingCommitLog(storeDir, "dedup-key-spec");
    const log = { commit: commits[commits.length - 1]! };
    const snapshot = await readRustScraplingSnapshot(storeDir, log.commit.content_hash, false);
    const built = buildRustScraplingMemoryWrite(log.commit, snapshot, {
      verified: false,
      maxBodyChars: 200,
    });
    assert.ok(built.extras.contentHashSource?.endsWith(":unverified"));
    const vSnapshot = await readRustScraplingSnapshot(storeDir, log.commit.content_hash, true);
    const verifiedBuild = buildRustScraplingMemoryWrite(log.commit, vSnapshot, {
      verified: true,
      maxBodyChars: 200,
    });
    assert.ok(!verifiedBuild.extras.contentHashSource?.endsWith(":unverified"));
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("envelope salvage notes surface as ingestion errors instead of silent partial writes", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "salvage-spec",
      url: `http://127.0.0.1:34241/${"x".repeat(1200)}`,
      commits: [
        {
          fetchedAtIso: "2026-12-13T01:42:02.321Z",
          fetchedAtUnixMs: 1797126122321,
          snapshot: { schema_version: 1, title: "Salvage", blocks: [] },
        },
      ],
    },
  ]);
  try {
    const ingest = await ingestRustScraplingLedger(new StorageManager(path.join(storeDir, "storage")), {
      storeDir,
      targets: ["salvage-spec"],
      dryRun: true,
    });
    if (ingest.ingested.length > 0 && ingest.ingested[0]?.skippedDuplicate) return;
    assert.ok(
      ingest.errors.some((e) => e.issues.some((i) => /salvage/.test(i))),
      "expected a salvage note to surface for an over-long source URL",
    );
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("unix ms one past the JS Date max records an issue instead of RangeErroring", async () => {
  // wB4's vector: 8640000000000001 pairs with the max-second ISO text under
  // the whole-second rule, so the ISO agreement check alone would pass and
  // the crash would surface later as a toISOString RangeError.
  const storeDir = await createFixtureStore([
    {
      target: "date-overflow",
      url: "http://127.0.0.1:34243/spec",
      commits: [
        {
          fetchedAtIso: new Date(8_640_000_000_000_000).toISOString(),
          fetchedAtUnixMs: 8_640_000_000_000_001,
          snapshot: { schema_version: 1, title: "Overflow", blocks: [] },
        },
      ],
    },
  ]);
  try {
    const verification = await verifyRustScraplingLedgerTarget(storeDir, "date-overflow");
    assert.equal(verification.verified, false);
    assert.ok(
      verification.issues.some((i) => /outside the JS Date range/.test(i)),
      `expected a Date-range issue, got: ${JSON.stringify(verification.issues)}`,
    );
    const ingest = await ingestRustScraplingLedger(new StorageManager(path.join(storeDir, "storage")), {
      storeDir,
      targets: ["date-overflow"],
      dryRun: true,
    });
    assert.equal(ingest.ingested.length, 0);
    assert.ok(
      ingest.errors.some((e) => e.issues.some((i) => /outside the JS Date range/.test(i))),
      `expected the ingest error, got: ${JSON.stringify(ingest.errors)}`,
    );
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("unix ms exactly at the JS Date max verifies but fails write prep with a clear error, not a crash", async () => {
  const storeDir = await createFixtureStore([
    {
      target: "date-boundary",
      url: "http://127.0.0.1:34244/spec",
      commits: [
        {
          fetchedAtIso: new Date(8_640_000_000_000_000).toISOString(),
          fetchedAtUnixMs: 8_640_000_000_000_000,
          snapshot: { schema_version: 1, title: "Boundary", blocks: [] },
        },
      ],
    },
  ]);
  try {
    const verification = await verifyRustScraplingLedgerTarget(storeDir, "date-boundary");
    assert.equal(verification.verified, true);
    const ingest = await ingestRustScraplingLedger(new StorageManager(path.join(storeDir, "storage")), {
      storeDir,
      targets: ["date-boundary"],
      dryRun: true,
    });
    // The envelope layer refuses the far-future ISO (offset beyond ±14:00),
    // so the boundary record fails at write prep — recorded, never thrown.
    assert.equal(ingest.errors.length, 1);
    assert.ok(
      ingest.errors.some((e) => e.issues.some((i) => /validAt is not a valid ISO 8601/.test(i))),
      `expected the write-prep error, got: ${JSON.stringify(ingest.errors)}`,
    );
    assert.equal(ingest.ingested.length, 0);
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});
