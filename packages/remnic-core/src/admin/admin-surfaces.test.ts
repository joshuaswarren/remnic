/**
 * Tests for the admin console surfaces (issue #1502).
 *
 * Each surface is exercised against the SAME core APIs the runtime uses so
 * the acceptance criteria ("scope inspector returns the same plan as runtime
 * resolver"; "promotion requires reason and enforces authorization"; etc.)
 * hold by construction rather than by mock.
 */
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { makeTempDir as managedMakeTempDir } from "../testing/tmp-dir.js";

import { NamespaceCatalog } from "../namespaces/catalog.js";
import { resolveScopeProfilePlan } from "../namespaces/scope-profiles.js";
import { parseConfig } from "../config.js";
import {
  AdminPromotionError,
  auditTranscripts,
  gatherMaintenanceHealth,
  inspectScope,
  listAdminNamespaces,
  promoteMemory,
  REDACTED,
  redactConfigText,
  redactSensitive,
  type PromotionStorageProvider,
} from "./admin-surfaces.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal namespace-enabled config for admin-surface tests. */
function makeConfig(overrides: Record<string, unknown> = {}) {
  return parseConfig({
    namespacesEnabled: true,
    defaultNamespace: "default",
    sharedNamespace: "shared",
    ...overrides,
  });
}

const makeTempDir = (): Promise<string> => managedMakeTempDir("remnic-admin-test-");

// ---------------------------------------------------------------------------
// redactSensitive
// ---------------------------------------------------------------------------

test("redactSensitive redacts bearer-token-shaped values and sensitive keys", () => {
  const redacted = redactSensitive({
    namespace: "default",
    // The KEY name triggers redaction (contains "token"); value is an inert fixture.
    authToken: "test-auth-token-fixture",
    nested: {
      // The KEY name triggers redaction (matches "bearer"); value is inert.
      bearer: "test-bearer-fixture",
      safe: "keep me",
      // The KEY name triggers redaction (matches "password"); value is inert.
      password: "test-password-fixture",
    },
    // A value matching BEARER_VALUE_RE under a non-sensitive key exercises the
    // value-based branch independently. "bearer-test" is obviously not a real
    // credential — it just matches the prefix regex.
    description: "bearer-test-fixture",
    // A ≥40-char opaque string under a non-sensitive key exercises the long-
    // opaque branch. All-a's has zero entropy so it won't trip secret scanners.
    opaqueField: "a".repeat(46),
    array: ["bearer-test-array-value", "normal value"],
    identityToken: "ns-test-routing-token", // routing token — NOT redacted (exempt key)
  });
  assert.equal(redacted.namespace, "default");
  assert.equal((redacted as Record<string, unknown>).authToken, REDACTED);
  assert.equal(
    ((redacted as Record<string, unknown>).nested as Record<string, unknown>).bearer,
    REDACTED,
  );
  assert.equal(
    ((redacted as Record<string, unknown>).nested as Record<string, unknown>).safe,
    "keep me",
  );
  assert.equal(
    ((redacted as Record<string, unknown>).nested as Record<string, unknown>).password,
    REDACTED,
  );
  // Value-based branch: "bearer-test-fixture" matches BEARER_VALUE_RE even under
  // a non-sensitive key.
  assert.equal((redacted as Record<string, unknown>).description, REDACTED);
  // Long-opaque branch: 46-char alphanumeric string under a non-sensitive key.
  assert.equal((redacted as Record<string, unknown>).opaqueField, REDACTED);
  // The 16-hex identity token must survive (it's a routing token, not a credential).
  assert.equal((redacted as Record<string, unknown>).identityToken, "ns-test-routing-token");
});

test("redactSensitive leaves primitives untouched", () => {
  assert.equal(redactSensitive("plain"), "plain");
  assert.equal(redactSensitive(42), 42);
  assert.equal(redactSensitive(true), true);
  assert.equal(redactSensitive(null), null);
});

// ---------------------------------------------------------------------------
// redactConfigText (COS-825: nested secrets leaked through config dumps)
// ---------------------------------------------------------------------------

test("redactConfigText redacts nested secret keys in parsed config text", () => {
  const raw = JSON.stringify({
    memoryDir: "/tmp/synthetic-memory",
    qmdEnabled: true,
    consolidateEveryN: 10,
    server: { authToken: "synthetic-server-token", port: 4318 },
    replicaPeers: {
      peers: [{ url: "http://peer-one.invalid:9100", token: "synthetic-peer-token" }],
    },
    providers: { openai: { apiKey: "synthetic-openai-key" } },
    database: { password: "synthetic-db-password" },
    authorName: "kept-author",
  });
  const out = redactConfigText(raw);
  const parsed: {
    server: { authToken: string; port: number };
    replicaPeers: { peers: Array<{ url: string; token: string }> };
    providers: { openai: { apiKey: string } };
    database: { password: string };
    memoryDir: string;
    authorName: string;
    qmdEnabled: boolean;
    consolidateEveryN: number;
  } = JSON.parse(out);
  assert.equal(parsed.server.authToken, REDACTED);
  assert.equal(parsed.replicaPeers.peers[0].token, REDACTED);
  assert.equal(parsed.providers.openai.apiKey, REDACTED);
  assert.equal(parsed.database.password, REDACTED);
  assert.equal(parsed.memoryDir, "/tmp/synthetic-memory");
  assert.equal(parsed.replicaPeers.peers[0].url, "http://peer-one.invalid:9100");
  assert.equal(parsed.authorName, "kept-author");
  assert.equal(parsed.qmdEnabled, true);
  assert.equal(parsed.consolidateEveryN, 10);
  for (const secret of [
    "synthetic-server-token",
    "synthetic-peer-token",
    "synthetic-openai-key",
    "synthetic-db-password",
  ]) {
    assert.equal(out.includes(secret), false, `expected "${secret}" to be redacted from the dump`);
  }
});

test("redactConfigText falls back to conservative regex redaction for unparsable files", () => {
  const raw = [
    "{",
    '  "memoryDir": "/tmp/synthetic-memory", // humans keep comments in this file',
    '  "server": { "authToken": "synthetic-server-token" },',
    '  "replicaPeers": { "peers": [{ "url": "http://peer-one.invalid:9100", "token": "synthetic-peer-token" }] },',
    '  "authorName": "kept-author"',
    "}",
  ].join("\n");
  const out = redactConfigText(raw);
  assert.equal(out.includes("synthetic-server-token"), false, "expected authToken redacted by fallback");
  assert.equal(out.includes("synthetic-peer-token"), false, "expected nested token redacted by fallback");
  assert.match(out, /<redacted>/);
  assert.match(out, /kept-author/);
  assert.match(out, /peer-one\.invalid:9100/);
});

test("redactConfigText redacts JSONC comments between a sensitive key and its value", () => {
  const raw = '{ "server": { "authToken" /* lagging note */ : "synthetic-server-token" } }';
  const out = redactConfigText(raw);
  assert.equal(out.includes("synthetic-server-token"), false, "expected comment-gap authToken redacted");
  assert.match(out, /<redacted>/);
});

test("redactConfigText takes the structured path for JSONC files and keeps non-secret fields", () => {
  const raw = [
    "{",
    '  // operator note',
    '  "server": { "authToken": "synthetic-server-token", "port": 4318 },',
    '  "authorName": "kept-author", /* trailing note */',
    '  "url": "http://peer-one.invalid:9100/x" // comment with a URL must not break strings',
    "}",
  ].join("\n");
  const out = redactConfigText(raw);
  const parsed: {
    server: { authToken: string; port: number };
    authorName: string;
    url: string;
  } = JSON.parse(out);
  assert.equal(parsed.server.authToken, REDACTED);
  assert.equal(parsed.server.port, 4318);
  assert.equal(parsed.authorName, "kept-author");
  assert.equal(parsed.url, "http://peer-one.invalid:9100/x");
});

test("redactConfigText survives an unterminated comment via the regex fallback", () => {
  const raw = [
    "{",
    '  "server": { "authToken": "synthetic-server-token" },',
    '  "authorName": "kept-author" /* never closed',
    "}",
  ].join("\n");
  const out = redactConfigText(raw);
  assert.equal(out.includes("synthetic-server-token"), false, "expected adjacent authToken redacted");
  assert.match(out, /kept-author/);
});

test("redactSensitive redacts the whole value of a sensitive key regardless of type", () => {
  const record = redactSensitive({
    apiKeys: ["synthetic-short-key", "synthetic-second-key"],
    credentials: { user: "kept-inside-credential-block", note: 42 },
    memoryDir: "/tmp/synthetic-memory",
    port: 4318,
  });
  assert.equal(record.apiKeys, REDACTED);
  assert.equal(record.credentials, REDACTED);
  assert.equal(record.memoryDir, "/tmp/synthetic-memory");
  assert.equal(record.port, 4318);
});

test("redactConfigText redacts trailing-comma JSONC via the structured path", () => {
  const out = redactConfigText('{"apiKeys": ["synthetic-short-key",], "memoryDir": "/tmp/keep"}');
  const parsed: { apiKeys: unknown; memoryDir: string } = JSON.parse(out);
  assert.equal(parsed.apiKeys, REDACTED);
  assert.equal(parsed.memoryDir, "/tmp/keep");
});

test("redactConfigText redacts an EOF line comment config through the structured path", () => {
  const out = redactConfigText('{"authToken": "synthetic-server-token", "authorName": "kept-author"} // trailing note');
  const parsed: { authToken: string; authorName: string } = JSON.parse(out);
  assert.equal(parsed.authToken, REDACTED);
  assert.equal(parsed.authorName, "kept-author");
});

test("redactConfigText decodes escaped key names in the fallback", () => {
  const out = redactConfigText('{"auth\\u0054oken": "synthetic-server-token" oops');
  assert.equal(out.includes("synthetic-server-token"), false, "expected escaped-key value redacted");
  assert.match(out, /<redacted>/);
});

test("redactConfigText redacts the property after a missing comma between scalars", () => {
  const out = redactConfigText('{"port": 4318 "authToken": "synthetic-server-token"}');
  assert.equal(out.includes("synthetic-server-token"), false, "expected authToken redacted after bare scalar");
  assert.match(out, /4318/);
  assert.match(out, /<redacted>/);
});

test("redactConfigText redacts the property after a missing comma following true", () => {
  const out = redactConfigText('{"qmdEnabled": true "openaiApiKey": "synthetic-openai-key"}');
  assert.equal(out.includes("synthetic-openai-key"), false, "expected apiKey redacted after true scalar");
  assert.match(out, /<redacted>/);
});

test("redactConfigText redacts the credential after a line-broken unfinished string", () => {
  const out = redactConfigText('{"label": "unfinished\n"authToken": "synthetic-server-token"}');
  assert.equal(out.includes("synthetic-server-token"), false, "expected credential redacted across line break");
  assert.match(out, /<redacted>/);
});

test("redactConfigText redacts the credential after a line-broken property name", () => {
  const out = redactConfigText('{"a\n": 1, "authToken": "synthetic-server-token"}');
  // The broken key suppresses the unpairable rest of its line: the credential
  // never appears and no <redacted> marker is needed.
  assert.equal(out.includes("synthetic-server-token"), false, "expected credential redacted after broken key");
  assert.equal(out.includes("authToken"), false, "expected the detached pair suppressed");
});

test("redactConfigText redacts everything after a line-break-split sensitive value", () => {
  const out = redactConfigText('{"authToken": "synthetic-server-token\nmore-secret-value"}');
  assert.equal(out.includes("synthetic-server-token"), false, "expected first secret segment redacted");
  assert.equal(out.includes("more-secret-value"), false, "expected post-break secret text redacted");
});

// ---------------------------------------------------------------------------
// inspectScope — single-user (namespaces disabled)
// ---------------------------------------------------------------------------

test("inspectScope returns a self-layer plan in single-user mode", () => {
  const config = parseConfig({ namespacesEnabled: false });
  const inspection = inspectScope({ config, sessionKey: "agent:bot:discord:channel:1" });
  assert.equal(inspection.principal, "default");
  assert.equal(inspection.scopeProfileId, null);
  assert.equal(inspection.codingOverlay, null);
  assert.ok(inspection.readNamespaces.length >= 1);
  assert.equal(inspection.writeNamespace, config.defaultNamespace);
  const selfLayer = inspection.layers.find((layer) => layer.id === "self");
  assert.ok(selfLayer, "a self layer must be present in single-user mode");
  assert.equal(selfLayer?.namespace, config.defaultNamespace);
});

// ---------------------------------------------------------------------------
// inspectScope — namespace-aware: principal derived from session key
// ---------------------------------------------------------------------------

test("inspectScope resolves a principal-scoped write namespace when namespaces are enabled", () => {
  const config = makeConfig({
    principalFromSessionKeyMode: "prefix",
    principalFromSessionKeyRules: [{ match: "alice:", principal: "alice" }],
    namespacePolicies: [{ name: "alice", readPrincipals: ["alice"], writePrincipals: ["alice"] }],
  });
  const inspection = inspectScope({ config, sessionKey: "alice:bot:discord:1" });
  assert.equal(inspection.principal, "alice");
  assert.equal(inspection.writeNamespace, "alice");
  assert.ok(
    inspection.readNamespaces.includes("alice"),
    "read namespaces must include the principal self namespace",
  );
  // The plan field MUST be present so the "same plan as runtime resolver"
  // acceptance test holds — the dashboard displays this verbatim.
  assert.ok(inspection.plan, "plan must be present");
  assert.equal(inspection.plan.baseNamespace, inspection.writeNamespace);
});

test("inspectScope surfaces a warning when namespaces are enabled but no principal resolves", () => {
  const config = makeConfig();
  const inspection = inspectScope({ config, sessionKey: undefined });
  assert.ok(
    inspection.warnings.some((w) => w.includes("no principal resolved")),
    "expected a no-principal warning",
  );
});

test("inspectScope flags an ignored namespace override that is not readable", () => {
  const config = makeConfig({
    namespacePolicies: [
      { name: "protected", readPrincipals: ["bob"], writePrincipals: ["bob"] },
    ],
  });
  const inspection = inspectScope({
    config,
    sessionKey: "alice:bot:x:1",
    namespace: "protected",
  });
  // The override is not readable by alice → warning + plan falls through.
  assert.equal(inspection.namespaceOverride, undefined);
  assert.ok(
    inspection.warnings.some((w) => w.includes("not readable")),
    "expected an ignored-override warning",
  );
});

// ---------------------------------------------------------------------------
// listAdminNamespaces
// ---------------------------------------------------------------------------

test("listAdminNamespaces returns disabled payload when the catalog is off", async () => {
  const config = parseConfig({ namespacesEnabled: false });
  const catalog = new NamespaceCatalog(config);
  const result = await listAdminNamespaces({ catalog });
  assert.equal(result.enabled, false);
  assert.equal(result.entries.length, 0);
});

test("listAdminNamespaces lists configured + discovered namespaces and marks stale entries", async () => {
  const memoryDir = await makeTempDir();
  try {
    const config = makeConfig({ memoryDir });
    const catalog = new NamespaceCatalog(config);
    await catalog.registerConfiguredNamespaces();
    const result = await listAdminNamespaces({ catalog, staleThresholdDays: 0 });
    assert.equal(result.enabled, true);
    // default + shared should both be present.
    const names = result.entries.map((entry) => entry.namespace);
    assert.ok(names.includes("default"), "default namespace must be listed");
    assert.ok(names.includes("shared"), "shared namespace must be listed");
    // staleThresholdDays: 0 → every entry written > 0 days ago is stale.
    // freshly-registered namespaces have no lastWriteAt, so they are stale.
    assert.ok(result.entries.every((entry) => entry.stale), "fresh entries should be stale");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("listAdminNamespaces filters by kind", async () => {
  const memoryDir = await makeTempDir();
  try {
    const config = makeConfig({ memoryDir });
    const catalog = new NamespaceCatalog(config);
    await catalog.registerConfiguredNamespaces();
    const result = await listAdminNamespaces({ catalog, filter: { kind: "default" } });
    assert.ok(result.entries.length > 0, "default kind filter must return the default namespace");
    assert.ok(result.entries.every((entry) => entry.kind === "default"));
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// gatherMaintenanceHealth
// ---------------------------------------------------------------------------

test("gatherMaintenanceHealth reports degraded mode when QMD probe fails", async () => {
  const memoryDir = await makeTempDir();
  try {
    const config = makeConfig({ memoryDir });
    const catalog = new NamespaceCatalog(config);
    await catalog.registerConfiguredNamespaces();
    const report = await gatherMaintenanceHealth({
      catalog,
      qmdHealthProvider: async () => {
        throw new Error("qmd unreachable");
      },
    });
    assert.equal(report.enabled, true);
    assert.equal(report.degradedMode, true);
    assert.ok(
      report.perNamespace.some((entry) => entry.qmdDegraded && entry.qmdError === "QMD health probe failed"),
      "the failing namespace must be flagged degraded with a sanitized error message",
    );
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("gatherMaintenanceHealth reports healthy when QMD probe returns available", async () => {
  const memoryDir = await makeTempDir();
  try {
    const config = makeConfig({ memoryDir });
    const catalog = new NamespaceCatalog(config);
    await catalog.registerConfiguredNamespaces();
    const report = await gatherMaintenanceHealth({
      catalog,
      qmdHealthProvider: async (namespace) => ({
        namespace,
        collection: `col-${namespace}`,
        available: true,
        collectionState: "present",
        debugStatus: "ok",
        installedVersion: "1.0.0",
        supportedVersion: "1.0.0",
        supported: true,
        upgradeAvailable: false,
        daemonMode: false,
      }),
    });
    assert.equal(report.degradedMode, false);
    assert.ok(report.perNamespace.every((entry) => !entry.qmdDegraded));
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// auditTranscripts
// ---------------------------------------------------------------------------

test("auditTranscripts detects mixed other/default data and stays dry-run", async () => {
  const memoryDir = await makeTempDir();
  try {
    // Seed a shared other/default file holding two distinct sessions.
    const transcriptsDir = path.join(memoryDir, "transcripts", "other", "default");
    await mkdir(transcriptsDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    await writeFile(
      path.join(transcriptsDir, `${today}.jsonl`),
      [
        JSON.stringify({ sessionKey: "pi-geek:abc", entry: "hello from abc", role: "user" }),
        JSON.stringify({ sessionKey: "pi-geek:def", entry: "hello from def", role: "user" }),
      ].join("\n") + "\n",
    );
    const report = await auditTranscripts(memoryDir);
    assert.equal(report.dryRun, true);
    assert.equal(report.mixedOtherDefault, true);
    assert.equal(report.distinctSessions, 2);
    assert.equal(report.movedEntries, 2);
    assert.ok(report.summary.includes("2 distinct sessions"));
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("auditTranscripts reports clean when no legacy data exists", async () => {
  const memoryDir = await makeTempDir();
  try {
    const report = await auditTranscripts(memoryDir);
    assert.equal(report.mixedOtherDefault, false);
    assert.equal(report.distinctSessions, 0);
    assert.equal(report.movedEntries, 0);
    assert.ok(report.summary.includes("nothing to migrate"));
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// promoteMemory — reason + authorization enforcement
// ---------------------------------------------------------------------------

/** In-memory storage provider for promotion tests. */
function makeMemoryStorageProvider(): PromotionStorageProvider & {
  written: Array<{ namespace: string; memoryId: string; tags: string[]; lineage: string[] }>;
} {
  const written: Array<{ namespace: string; memoryId: string; tags: string[]; lineage: string[] }> = [];
  let counter = 0;
  return {
    written,
    readMemory: async () => ({
      category: "fact" as const,
      content: "the sky is blue",
      frontmatter: { confidence: 0.9, tags: ["test"] } as never,
    }),
    writePromotedMemory: async (namespace, memory) => {
      counter += 1;
      const memoryId = `promoted-${counter}`;
      written.push({
        namespace,
        memoryId,
        tags: memory.tags,
        lineage: memory.lineage ?? [],
      });
      return memoryId;
    },
  };
}

test("promoteMemory rejects an empty reason", async () => {
  const config = makeConfig();
  const storage = makeMemoryStorageProvider();
  await assert.rejects(
    () =>
      promoteMemory({
        config,
        sourceMemoryId: "mem-1",
        sourceNamespace: "default",
        targets: [{ kind: "explicit", namespace: "shared" }],
        reason: "   ",
        actor: "operator",
        storage,
      }),
    (err: unknown) => err instanceof AdminPromotionError && err.code === "reason_required",
  );
});

test("promoteMemory rejects when no targets are supplied", async () => {
  const config = makeConfig();
  const storage = makeMemoryStorageProvider();
  await assert.rejects(
    () =>
      promoteMemory({
        config,
        sourceMemoryId: "mem-1",
        sourceNamespace: "default",
        targets: [],
        reason: "ok reason",
        actor: "operator",
        storage,
      }),
    (err: unknown) => err instanceof AdminPromotionError && err.code === "targets_required",
  );
});

test("promoteMemory writes into an explicit writable target namespace and records audit lineage", async () => {
  const config = makeConfig({
    namespacePolicies: [
      { name: "shared", readPrincipals: ["alice"], writePrincipals: ["alice"] },
    ],
  });
  const storage = makeMemoryStorageProvider();
  const result = await promoteMemory({
    config,
    sourceMemoryId: "mem-1",
    sourceNamespace: "default",
    principal: "alice",
    targets: [{ kind: "explicit", namespace: "shared" }],
    reason: "promote for team visibility",
    actor: "alice",
    storage,
  });
  assert.equal(result.ok, true);
  assert.equal(result.targets.length, 1);
  assert.equal(result.targets[0]?.promoted, true);
  assert.equal(result.targets[0]?.namespace, "shared");
  assert.equal(result.audit.reason, "promote for team visibility");
  assert.equal(result.audit.targets.length, 1);
  assert.equal(result.audit.targets[0]?.promoted, true);
  assert.equal(storage.written.length, 1);
  assert.equal(storage.written[0]?.namespace, "shared");
  assert.ok(storage.written[0]?.tags.includes("admin-promotion-explicit"));
  assert.deepEqual(storage.written[0]?.lineage, ["mem-1"]);
});

test("promoteMemory refuses an explicit target the principal cannot write", async () => {
  const config = makeConfig({
    namespacePolicies: [
      { name: "protected", readPrincipals: ["bob"], writePrincipals: ["bob"] },
    ],
  });
  const storage = makeMemoryStorageProvider();
  const result = await promoteMemory({
    config,
    sourceMemoryId: "mem-1",
    sourceNamespace: "default",
    principal: "alice",
    targets: [{ kind: "explicit", namespace: "protected" }],
    reason: "attempt unauthorized promotion",
    actor: "alice",
    storage,
  });
  assert.equal(result.ok, false);
  assert.equal(result.targets[0]?.authorized, false);
  assert.equal(result.targets[0]?.promoted, false);
  assert.equal(storage.written.length, 0);
});

test("promoteMemory throws source_not_found when the source memory is absent", async () => {
  const config = makeConfig();
  const storage: PromotionStorageProvider = {
    readMemory: async () => null,
    writePromotedMemory: async () => "unused",
  };
  await assert.rejects(
    () =>
      promoteMemory({
        config,
        sourceMemoryId: "missing",
        sourceNamespace: "default",
        targets: [{ kind: "explicit", namespace: "shared" }],
        reason: "ok",
        actor: "alice",
        storage,
      }),
    (err: unknown) => err instanceof AdminPromotionError && err.code === "source_not_found",
  );
});

// ---------------------------------------------------------------------------
// gatherMaintenanceHealth — honest QMD state classification (issue #1658 thread 1)
// ---------------------------------------------------------------------------

/** Build a QMD health snapshot fixture for the provider. */
function qmdFixture(namespace: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    namespace,
    collection: `col-${namespace}`,
    available: true,
    collectionState: "present",
    debugStatus: "ok",
    installedVersion: "1.0.0",
    supportedVersion: "1.0.0",
    supported: true,
    upgradeAvailable: false,
    daemonMode: false,
    ...overrides,
  };
}

test("gatherMaintenanceHealth classifies a present QMD collection as healthy (issue #1658 thread 1)", async () => {
  const memoryDir = await makeTempDir();
  try {
    const config = makeConfig({ memoryDir });
    const catalog = new NamespaceCatalog(config);
    await catalog.registerConfiguredNamespaces();
    const report = await gatherMaintenanceHealth({
      catalog,
      qmdHealthProvider: async (ns) => qmdFixture(ns, { collectionState: "present" }),
    });
    assert.equal(report.degradedMode, false);
    const entry = report.perNamespace.find((e) => e.namespace === "default");
    assert.ok(entry, "default namespace entry must exist");
    assert.equal(entry!.qmdState, "healthy");
    assert.equal(entry!.qmdDegraded, false);
    assert.match(entry!.qmdStateReason, /ready/i);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("gatherMaintenanceHealth classifies an unknown collection state distinctly from missing (issue #1658 thread 1)", async () => {
  const memoryDir = await makeTempDir();
  try {
    const config = makeConfig({ memoryDir });
    const catalog = new NamespaceCatalog(config);
    await catalog.registerConfiguredNamespaces();
    const report = await gatherMaintenanceHealth({
      catalog,
      qmdHealthProvider: async (ns) => qmdFixture(ns, { collectionState: "unknown" }),
    });
    // "unknown" is still counted degraded (matches the router health path) so
    // aggregate alerting is unchanged, but it is now RENDERED honestly as a
    // distinct state rather than collapsed into "missing".
    assert.equal(report.degradedMode, true);
    const entry = report.perNamespace.find((e) => e.namespace === "default");
    assert.ok(entry);
    assert.equal(entry!.qmdState, "unknown");
    assert.equal(entry!.qmdDegraded, true);
    assert.match(entry!.qmdStateReason, /transient/i);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("gatherMaintenanceHealth classifies a missing collection as an actionable state (issue #1658 thread 1)", async () => {
  const memoryDir = await makeTempDir();
  try {
    const config = makeConfig({ memoryDir });
    const catalog = new NamespaceCatalog(config);
    await catalog.registerConfiguredNamespaces();
    const report = await gatherMaintenanceHealth({
      catalog,
      qmdHealthProvider: async (ns) => qmdFixture(ns, { collectionState: "missing" }),
    });
    const entry = report.perNamespace.find((e) => e.namespace === "default");
    assert.ok(entry);
    assert.equal(entry!.qmdState, "missing");
    assert.equal(entry!.qmdDegraded, true);
    assert.match(entry!.qmdStateReason, /not built|index/i);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("gatherMaintenanceHealth classifies an unavailable backend distinctly (issue #1658 thread 1)", async () => {
  const memoryDir = await makeTempDir();
  try {
    const config = makeConfig({ memoryDir });
    const catalog = new NamespaceCatalog(config);
    await catalog.registerConfiguredNamespaces();
    const report = await gatherMaintenanceHealth({
      catalog,
      qmdHealthProvider: async (ns) => qmdFixture(ns, { available: false, collectionState: "unknown" }),
    });
    const entry = report.perNamespace.find((e) => e.namespace === "default");
    assert.ok(entry);
    assert.equal(entry!.qmdState, "unavailable");
    assert.equal(entry!.qmdDegraded, true);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("gatherMaintenanceHealth reports not_probed when no provider is supplied (issue #1658 thread 1)", async () => {
  const memoryDir = await makeTempDir();
  try {
    const config = makeConfig({ memoryDir });
    const catalog = new NamespaceCatalog(config);
    await catalog.registerConfiguredNamespaces();
    const report = await gatherMaintenanceHealth({ catalog });
    const entry = report.perNamespace.find((e) => e.namespace === "default");
    assert.ok(entry);
    assert.equal(entry!.qmdState, "not_probed");
    assert.equal(entry!.qmdDegraded, false);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// promoteMemory — honest project-context promotion reasons (issue #1658 thread 2)
// ---------------------------------------------------------------------------

test("promoteMemory reports an honest 'no active scope profile' reason for a project target without a profile (issue #1658 thread 2)", async () => {
  const config = makeConfig();
  const storage = makeMemoryStorageProvider();
  const result = await promoteMemory({
    config,
    sourceMemoryId: "mem-1",
    sourceNamespace: "default",
    principal: "alice",
    targets: [{ kind: "userProject" }],
    reason: "promote project fact",
    actor: "alice",
    storage,
    // scopeProfilePlan omitted → no active profile.
  });
  assert.equal(result.ok, false);
  const target = result.targets[0]!;
  assert.equal(target.authorized, false);
  assert.equal(target.namespace, "");
  assert.match(target.reason, /no active scope profile/);
  assert.match(target.reason, /coding context/i);
  assert.equal(storage.written.length, 0);
});

test("promoteMemory reports an honest 'no active scope profile' reason for a non-project target without a profile (issue #1658 thread 2)", async () => {
  const config = makeConfig();
  const storage = makeMemoryStorageProvider();
  const result = await promoteMemory({
    config,
    sourceMemoryId: "mem-1",
    sourceNamespace: "default",
    principal: "alice",
    targets: [{ kind: "serverShared" }],
    reason: "promote shared fact",
    actor: "alice",
    storage,
  });
  assert.equal(result.ok, false);
  const target = result.targets[0]!;
  assert.match(target.reason, /no active scope profile/);
  // Non-project targets must NOT mention coding context.
  assert.doesNotMatch(target.reason, /coding context/i);
});

test("promoteMemory surfaces the profile layer's 'missing project context' reason when a project target is configured but unresolvable (issue #1658 thread 2)", async () => {
  const config = makeConfig({
    defaultScopeProfile: "team",
    scopeProfiles: {
      team: {
        readOrder: ["userGlobal"],
        writeDefault: "userGlobal",
        promotionTargets: ["userProject"],
        autoPromote: { enabled: false, targets: [], categories: ["fact"], minConfidenceTier: "speculative" },
      },
    },
    principalFromSessionKeyMode: "prefix",
    principalFromSessionKeyRules: [{ match: "alice:", principal: "alice" }],
    namespacePolicies: [{ name: "alice", readPrincipals: ["alice"], writePrincipals: ["alice"] }],
  });
  // No coding context → the userProject layer resolves "missing project context".
  const scopeProfilePlan = resolveScopeProfilePlan({
    config,
    principal: "alice",
    codingContext: null,
    codingOverlay: null,
  });
  assert.ok(scopeProfilePlan, "scope profile must be active for this config");
  const storage = makeMemoryStorageProvider();
  const result = await promoteMemory({
    config,
    sourceMemoryId: "mem-1",
    sourceNamespace: "alice",
    principal: "alice",
    targets: [{ kind: "userProject" }],
    reason: "promote project fact",
    actor: "alice",
    storage,
    scopeProfilePlan,
  });
  assert.equal(result.ok, false);
  const target = result.targets[0]!;
  assert.equal(target.authorized, false);
  assert.match(target.reason, /missing project context/i);
});

// ---------------------------------------------------------------------------
// inspectScope — read-only override honest warning (issue #1658 thread 6)
// ---------------------------------------------------------------------------

test("inspectScope warns when an explicit override is readable but not writable (issue #1658 thread 6)", () => {
  const config = makeConfig({
    principalFromSessionKeyMode: "prefix",
    principalFromSessionKeyRules: [{ match: "alice:", principal: "alice" }],
    namespacePolicies: [
      // alice can READ "audit-log" but cannot WRITE it.
      { name: "audit-log", readPrincipals: ["alice", "bob"], writePrincipals: ["bob"] },
      { name: "alice", readPrincipals: ["alice"], writePrincipals: ["alice"] },
    ],
  });
  const inspection = inspectScope({
    config,
    sessionKey: "alice:bot:x:1",
    namespace: "audit-log",
  });
  // The override is readable → it becomes the effective write namespace...
  assert.equal(inspection.namespaceOverride, "audit-log");
  assert.equal(inspection.writeNamespace, "audit-log");
  // ...but alice cannot write it → an honest warning must surface the mismatch.
  assert.ok(
    inspection.warnings.some(
      (w) => w.includes("audit-log") && w.includes("not writable") && w.includes("writes will be rejected"),
    ),
    "expected a read-only-override warning; got: " + JSON.stringify(inspection.warnings),
  );
});

test("inspectScope does not warn when an explicit override is writable (issue #1658 thread 6)", () => {
  const config = makeConfig({
    principalFromSessionKeyMode: "prefix",
    principalFromSessionKeyRules: [{ match: "alice:", principal: "alice" }],
    namespacePolicies: [
      { name: "shared", readPrincipals: ["alice"], writePrincipals: ["alice"] },
      { name: "alice", readPrincipals: ["alice"], writePrincipals: ["alice"] },
    ],
  });
  const inspection = inspectScope({
    config,
    sessionKey: "alice:bot:x:1",
    namespace: "shared",
  });
  assert.equal(inspection.namespaceOverride, "shared");
  assert.ok(
    !inspection.warnings.some((w) => w.includes("not writable")),
    "no read-only-override warning expected for a writable override",
  );
});

test("gatherMaintenanceHealth preserves the original qmdDegraded invariant for an unrecognized collectionState (issue #1658 thread 1)", async () => {
  // The original degraded formula was: !available || "missing" || "unknown".
  // An available backend with any OTHER collectionState (present/skipped/and any
  // unrecognized value) was NOT degraded. The classified qmdState surfaces the
  // unrecognized value honestly, but the degraded bit must stay false so the
  // aggregate alerting invariant is byte-for-byte unchanged.
  const memoryDir = await makeTempDir();
  try {
    const config = makeConfig({ memoryDir });
    const catalog = new NamespaceCatalog(config);
    await catalog.registerConfiguredNamespaces();
    const report = await gatherMaintenanceHealth({
      catalog,
      qmdHealthProvider: async (ns) =>
        qmdFixture(ns, { collectionState: "future-state" }),
    });
    const entry = report.perNamespace.find((e) => e.namespace === "default");
    assert.ok(entry);
    assert.equal(entry!.qmdDegraded, false, "unrecognized collectionState must not flip degraded (unchanged semantics)");
    assert.equal(entry!.qmdState, "unknown");
    assert.match(entry!.qmdStateReason, /unrecognized collection state 'future-state'/);
    assert.equal(report.degradedMode, false);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
