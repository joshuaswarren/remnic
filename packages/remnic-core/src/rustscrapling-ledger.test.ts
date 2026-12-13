import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
          fetchedAtIso: "2026-12-12T15:30:00Z",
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
      "2026-12-12T15:30:00Z",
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
