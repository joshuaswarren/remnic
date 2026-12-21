import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
/**
 * QMD index-health doctor check (Joshua #15458/#15509).
 *
 * Covers the sessionless recall-latency probe and the fragmentation
 * thresholds: freelist (sqlite bloat) and inactive-document ratio, the
 * cold-install "no index yet" ok path, the corrupt-file warn path, and the
 * upstream-compatible index-path resolution.
 */
import test from "node:test";
import { parseConfig } from "./config.js";
import {
  type QmdIndexMetrics,
  assessQmdIndexHealth,
  defaultQmdIndexPath,
  QMD_INDEX_DEAD_DOC_WARN_RATIO,
  QMD_INDEX_FREELIST_WARN_RATIO,
  QMD_INDEX_PROBE_ERROR_MS,
  QMD_INDEX_PROBE_WARN_MS,
  readQmdIndexMetrics,
  summarizeQmdIndexHealth,
} from "./operator-doctor-qmd-index.js";
import { type OperatorToolkitOrchestrator, runOperatorDoctor } from "./operator-toolkit.js";
import { openBetterSqlite3 } from "./runtime/better-sqlite.js";
import { StorageManager } from "./storage.js";

async function makeTempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "qmd-index-doctor-"));
}

/** Build a sqlite file shaped like upstream qmd's index (store.ts). */
function seedQmdIndex(
  dbPath: string,
  opts: { documents?: number; inactive?: number; bulkRows?: number } = {},
): void {
  const { documents = 4, inactive = 0, bulkRows = 0 } = opts;
  const db = openBetterSqlite3(dbPath);
  try {
    db.exec(`
      CREATE TABLE documents (
        id INTEGER PRIMARY KEY,
        collection TEXT,
        path TEXT,
        hash TEXT,
        title TEXT,
        active INTEGER DEFAULT 1
      );
      CREATE TABLE content (hash TEXT PRIMARY KEY, doc TEXT);
      CREATE TABLE content_vectors (hash TEXT, seq INTEGER, embedding BLOB);
      CREATE VIRTUAL TABLE documents_fts USING fts5(filepath, title, body);
    `);
    const insertDoc = db.prepare(
      "INSERT INTO documents (collection, path, hash, title, active) VALUES (?, ?, ?, ?, ?)",
    );
    const insertFts = db.prepare(
      "INSERT INTO documents_fts (rowid, filepath, title, body) VALUES (?, ?, ?, ?)",
    );
    const insertVec = db.prepare("INSERT INTO content_vectors (hash, seq, embedding) VALUES (?, ?, ?)");
    const insertContent = db.prepare("INSERT INTO content (hash, doc) VALUES (?, ?)");
    for (let i = 0; i < documents; i += 1) {
      const hash = `hash${i}`;
      insertDoc.run("notes", `notes/doc${i}.md`, hash, `document ${i} title`, i < inactive ? 0 : 1);
      insertFts.run(i + 1, `notes/doc${i}.md`, `document ${i} title`, `body of document ${i}`);
      insertVec.run(hash, 0, Buffer.alloc(16, i));
      insertContent.run(hash, `body of document ${i}`);
    }
    // Bulk filler that is deleted before close: leaves freelist pages behind
    // (auto_vacuum is off by default), emulating real index bloat.
    if (bulkRows > 0) {
      const filler = "x".repeat(4000);
      const insertBulk = db.prepare("INSERT INTO content (hash, doc) VALUES (?, ?)");
      for (let i = 0; i < bulkRows; i += 1) insertBulk.run(`bulk${i}`, filler);
      db.prepare("DELETE FROM content WHERE hash LIKE 'bulk%'").run();
    }
  } finally {
    db.close();
  }
}

function baseMetrics(overrides: Partial<QmdIndexMetrics> = {}): QmdIndexMetrics {
  return {
    indexPath: "/tmp/index.sqlite",
    exists: true,
    sizeBytes: 1024,
    openMs: 1,
    probeMs: 5,
    pageCount: 100,
    freelistCount: 0,
    freelistRatio: 0,
    documentsTotal: 10,
    documentsInactive: 0,
    deadDocRatio: 0,
    probeLegs: { fts_scan: 2 },
    legsSkipped: [],
    ...overrides,
  };
}

test("defaultQmdIndexPath: honours env overrides and falls back to ~/.cache/qmd", () => {
  assert.equal(defaultQmdIndexPath({ INDEX_PATH: "/custom/idx.sqlite" }), "/custom/idx.sqlite");
  assert.equal(
    defaultQmdIndexPath({ QMD_INDEX: "/qmd-env/idx.sqlite" }),
    "/qmd-env/idx.sqlite",
  );
  assert.equal(
    defaultQmdIndexPath({ XDG_CACHE_HOME: "/xdg" }, "work"),
    path.join("/xdg", "qmd", "work.sqlite"),
  );
  assert.equal(
    defaultQmdIndexPath({}, "index"),
    path.join(os.homedir(), ".cache", "qmd", "index.sqlite"),
  );
});

test("assessQmdIndexHealth: healthy metrics stay ok", () => {
  const { status, reasons } = assessQmdIndexHealth(baseMetrics());
  assert.equal(status, "ok");
  assert.equal(reasons.length, 0);
});

test("assessQmdIndexHealth: probe latency warns under and errors at the 1 s budget", () => {
  assert.equal(
    assessQmdIndexHealth(baseMetrics({ probeMs: QMD_INDEX_PROBE_WARN_MS })).status,
    "warn",
  );
  assert.equal(
    assessQmdIndexHealth(baseMetrics({ probeMs: QMD_INDEX_PROBE_WARN_MS - 1 })).status,
    "ok",
  );
  const err = assessQmdIndexHealth(baseMetrics({ probeMs: QMD_INDEX_PROBE_ERROR_MS }));
  assert.equal(err.status, "error");
  assert.match(err.reasons[0] ?? "", /crossed the 1 s budget/);
});

test("assessQmdIndexHealth: freelist and dead-doc ratios warn at threshold", () => {
  const freelist = assessQmdIndexHealth(
    baseMetrics({ freelistRatio: QMD_INDEX_FREELIST_WARN_RATIO }),
  );
  assert.equal(freelist.status, "warn");
  assert.match(freelist.reasons[0] ?? "", /bloat/);

  const deadDocs = assessQmdIndexHealth(
    baseMetrics({ deadDocRatio: QMD_INDEX_DEAD_DOC_WARN_RATIO }),
  );
  assert.equal(deadDocs.status, "warn");
  assert.match(deadDocs.reasons[0] ?? "", /dead-doc/);

  // Just under threshold stays ok.
  assert.equal(
    assessQmdIndexHealth(
      baseMetrics({
        freelistRatio: QMD_INDEX_FREELIST_WARN_RATIO - 0.01,
        deadDocRatio: QMD_INDEX_DEAD_DOC_WARN_RATIO - 0.01,
      }),
    ).status,
    "ok",
  );
});

test("readQmdIndexMetrics: reads a healthy qmd-shaped index read-only", async () => {
  const dir = await makeTempDir();
  try {
    const dbPath = path.join(dir, "index.sqlite");
    seedQmdIndex(dbPath, { documents: 5, inactive: 1 });
    const metrics = await readQmdIndexMetrics(dbPath);
    assert.equal(metrics.exists, true);
    assert.equal(metrics.openError, undefined);
    assert.equal(metrics.documentsTotal, 5);
    assert.equal(metrics.documentsInactive, 1);
    assert.equal(metrics.deadDocRatio, 0.2);
    assert.ok(metrics.probeMs !== null && metrics.probeMs >= 0);
    assert.ok(Object.keys(metrics.probeLegs).length > 0);
    assert.ok((metrics.pageCount ?? 0) > 0);
    assert.equal(metrics.freelistRatio, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readQmdIndexMetrics: absent index reports exists=false with no error", async () => {
  const metrics = await readQmdIndexMetrics(path.join(os.tmpdir(), "definitely-missing-qmd-index.sqlite"));
  assert.equal(metrics.exists, false);
  assert.equal(metrics.openError, undefined);
});

test("readQmdIndexMetrics: a directory at the index path reports openError, not cold-install", async () => {
  const dir = await makeTempDir();
  try {
    const metrics = await readQmdIndexMetrics(dir); // a directory, not a file
    assert.equal(metrics.exists, true);
    assert.ok(metrics.openError);
    const check = await summarizeQmdIndexHealth({ indexPath: dir });
    assert.equal(check.status, "warn", "a non-file index path must not report 'nothing indexed'");
    assert.match(check.summary, /could not be opened|not a file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readQmdIndexMetrics: corrupt file reports an openError instead of ok metrics", async () => {
  const dir = await makeTempDir();
  try {
    const dbPath = path.join(dir, "index.sqlite");
    await writeFile(dbPath, "this is not a sqlite database at all, just text", "utf-8");
    const metrics = await readQmdIndexMetrics(dbPath);
    assert.equal(metrics.exists, true);
    assert.ok(metrics.openError, "expected an open/read error for a non-sqlite file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readQmdIndexMetrics: open failures surface via openError + native flag", async () => {
  const dir = await makeTempDir();
  try {
    const dbPath = path.join(dir, "index.sqlite");
    seedQmdIndex(dbPath);
    const metrics = await readQmdIndexMetrics(dbPath, () => {
      throw new Error(
        "NODE_MODULE_VERSION mismatch: better_sqlite3.node was compiled against a different Node.js version",
      );
    });
    assert.equal(metrics.exists, true);
    assert.ok(metrics.openError);
    assert.equal(metrics.nativeBindingMismatch, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("summarizeQmdIndexHealth: qmd disabled resolves ok without touching disk", async () => {
  const check = await summarizeQmdIndexHealth({ enabled: false });
  assert.equal(check.key, "qmd_index_health");
  assert.equal(check.status, "ok");
  assert.match(check.summary, /disabled/);
});

test("summarizeQmdIndexHealth: missing index is a cold-install ok, not an error", async () => {
  const dir = await makeTempDir();
  try {
    const check = await summarizeQmdIndexHealth({
      env: { QMD_INDEX: path.join(dir, "nope.sqlite") },
    });
    assert.equal(check.status, "ok");
    assert.match(check.summary, /nothing indexed|No QMD index/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("summarizeQmdIndexHealth: healthy index resolves ok with metrics in details", async () => {
  const dir = await makeTempDir();
  try {
    const dbPath = path.join(dir, "index.sqlite");
    seedQmdIndex(dbPath);
    const check = await summarizeQmdIndexHealth({ indexPath: dbPath });
    assert.equal(check.status, "ok");
    // SAFETY: summarizeQmdIndexHealth stores the probe's QmdIndexMetrics under details.
    const details = check.details as QmdIndexMetrics;
    assert.equal(details.documentsTotal, 4);
    assert.ok(details.probeMs !== null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("summarizeQmdIndexHealth: bloated index warns with cleanup remediation", async () => {
  const dir = await makeTempDir();
  try {
    const dbPath = path.join(dir, "index.sqlite");
    // 8 docs, 4 inactive (50% ≥ 30% threshold) plus deleted bulk rows that
    // leave freelist pages behind.
    seedQmdIndex(dbPath, { documents: 8, inactive: 4, bulkRows: 200 });
    const metrics = await readQmdIndexMetrics(dbPath);
    assert.ok(
      (metrics.freelistRatio ?? 0) >= QMD_INDEX_FREELIST_WARN_RATIO,
      `fixture should produce freelist bloat, got ${metrics.freelistRatio}`,
    );
    const check = await summarizeQmdIndexHealth({ indexPath: dbPath });
    assert.equal(check.status, "warn");
    assert.match(check.summary, /inactive docs|free pages/);
    assert.match(check.remediation ?? "", /qmd cleanup/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("summarizeQmdIndexHealth: unopenable index warns, never errors silently", async () => {
  const dir = await makeTempDir();
  try {
    const dbPath = path.join(dir, "index.sqlite");
    await writeFile(dbPath, "garbage bytes, not sqlite", "utf-8");
    const check = await summarizeQmdIndexHealth({ indexPath: dbPath });
    assert.equal(check.status, "warn");
    assert.match(check.summary, /could not be opened|page_count/);
    assert.ok(check.remediation);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readQmdIndexMetrics: schema drift (documents without title) degrades to warn, never throws", async () => {
  const dir = await makeTempDir();
  try {
    const dbPath = path.join(dir, "index.sqlite");
    const db = openBetterSqlite3(dbPath);
    try {
      // A drifted `documents` table — no `title` column — must not crash the probe.
      db.exec("CREATE TABLE documents (id INTEGER PRIMARY KEY, path TEXT, active INTEGER DEFAULT 1)");
      db.prepare("INSERT INTO documents (path, active) VALUES ('a.md', 1)").run();
    } finally {
      db.close();
    }
    const metrics = await readQmdIndexMetrics(dbPath);
    assert.equal(metrics.exists, true);
    const check = await summarizeQmdIndexHealth({ indexPath: dbPath });
    assert.ok(check.status === "ok" || check.status === "warn", "doctor must not throw on schema drift");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("summarizeQmdIndexHealth: remediation targets the named index", async () => {
  const dir = await makeTempDir();
  try {
    const dbPath = path.join(dir, "work.sqlite");
    seedQmdIndex(dbPath, { documents: 8, inactive: 4, bulkRows: 200 });
    const check = await summarizeQmdIndexHealth({ indexPath: dbPath, indexName: "work" });
    assert.equal(check.status, "warn");
    assert.match(check.remediation ?? "", /qmd update --index work/);
    assert.match(check.remediation ?? "", /qmd cleanup --index work/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("summarizeQmdIndexHealth: openDb failures warn with remediation", async () => {
  const dir = await makeTempDir();
  try {
    const dbPath = path.join(dir, "index.sqlite");
    seedQmdIndex(dbPath);
    const check = await summarizeQmdIndexHealth({
      indexPath: dbPath,
      openDb: () => {
        throw new Error("simulated open failure");
      },
    });
    assert.equal(check.status, "warn");
    // displayErrorDetail redacts raw messages — the summary carries the
    // error class name, not the injected text.
    assert.match(check.summary, /could not be opened read-only \(Error\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runOperatorDoctor: emits the qmd_index_health check (disabled when qmd is off)", async () => {
  const root = await makeTempDir();
  try {
    const memoryDir = path.join(root, "memory");
    const workspaceDir = path.join(root, "workspace");
    await mkdir(memoryDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });
    const rawConfig = {
      openaiApiKey: "sk-test",
      memoryDir,
      workspaceDir,
      qmdEnabled: false,
      transcriptEnabled: false,
      hourlySummariesEnabled: false,
      identityEnabled: false,
      identityContinuityEnabled: false,
      sharedContextEnabled: false,
      captureMode: "implicit",
      namespacesEnabled: false,
      defaultNamespace: "global",
    };
    const config = parseConfig(rawConfig);
    const configPath = path.join(root, "openclaw.json");
    await writeFile(
      configPath,
      JSON.stringify({ plugins: { entries: { "openclaw-remnic": { config: rawConfig } } } }, null, 2),
      "utf-8"
    );
    const orchestrator: OperatorToolkitOrchestrator = {
      config,
      storage: new StorageManager(memoryDir),
      qmd: {
        async probe() {
          return false;
        },
        isAvailable() {
          return false;
        },
        async ensureCollection() {
          return "skipped";
        },
        debugStatus() {
          return "disabled";
        },
      },
      conversationIndexCoordinator: {
        async getHealth() {
          return {
            enabled: false,
            backend: "qmd" as const,
            status: "disabled" as const,
            chunkDocCount: 0,
            lastUpdateAt: null,
          };
        },
        async rebuild() {
          return { chunks: 0, skipped: true, reason: "disabled", embedded: false, rebuilt: false };
        },
      },
    };
    const report = await runOperatorDoctor({ configPath, orchestrator });
    const check = report.checks.find((c) => c.key === "qmd_index_health");
    assert.ok(check, "expected a qmd_index_health check in the doctor report");
    assert.equal(check?.status, "ok");
    assert.match(check?.summary ?? "", /disabled/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
