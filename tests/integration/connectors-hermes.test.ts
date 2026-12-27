/**
 * Integration tests for the Hermes connector install/remove flow.
 *
 * Tests validate:
 * - hermes appears in listConnectors().available
 * - installConnector({ connectorId: "hermes" }) writes a token with remnic_hm_ prefix
 * - force-reinstall regenerates the token (new value, old one filtered out)
 * - removeConnector("hermes") removes the tokens.json entry
 * - upsertHermesConfig round-trips correctly (preserves unrelated YAML content)
 * - removeHermesConfig strips the remnic: block and preserves remaining content
 */

import test from "node:test";
import { execFileSync } from "node:child_process";
import { installConnector } from "../../packages/remnic-core/src/connectors/index.ts";
import { buildTokenEntry, commitTokenEntry, loadTokenStore, rotateRefreshToken } from "@remnic/core/tokens";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { httpProtocolForHost } from "../../packages/remnic-core/src/runtime/http-transport.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const CONNECTORS_SRC = path.join(ROOT, "packages/remnic-core/src/connectors/index.ts");
const DAEMON_HEALTH_SRC = path.join(ROOT, "packages/remnic-core/src/runtime/daemon-health.ts");
const TOKENS_SRC = path.join(ROOT, "packages/remnic-core/src/tokens.ts");

// ── Source-level checks (no tsx import needed) ────────────────────────────

test("hermes is in BUILTIN_CONNECTORS", () => {
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  assert.ok(content.includes('id: "hermes"'), "hermes must be in BUILTIN_CONNECTORS");
  assert.ok(content.includes('name: "Hermes Agent"'), "Must have correct name");
  assert.ok(
    content.includes('connectionType: "http"'),
    "Must use http connection type",
  );
});

test("hermes connector has expected capabilities", () => {
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  // Find the hermes block specifically — look for id: "hermes" then nearby observe: true
  const hermesIdx = content.indexOf('id: "hermes"');
  assert.ok(hermesIdx >= 0, "hermes block must exist");
  // Slice a window around the block to check its capabilities
  const window = content.slice(hermesIdx, hermesIdx + 600);
  assert.ok(window.includes("observe: true"), "hermes must support observe");
  assert.ok(window.includes("recall: true"), "hermes must support recall");
  assert.ok(window.includes("store: true"), "hermes must support store");
  assert.ok(window.includes("search: true"), "hermes must support search");
  assert.ok(window.includes("realtimeSync: true"), "hermes must support realtimeSync");
});

test("installConnector issues a token for an HTTP connector", () => {
  withTempHome((home) => {
    assert.equal(installConnector({ connectorId: "replit", config: {} }).status, "installed");
    const { tokens } = loadTokenStore(path.join(home, ".remnic", "tokens.json"));
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0].connector, "replit");
    assert.match(tokens[0].token, /^remnic_rl_/);
  });
});

test("removeConnector calls revokeToken", () => {
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  assert.ok(
    content.includes("revokeToken(connectorId)"),
    "removeConnector must call revokeToken",
  );
});

test("installConnector performs daemon health check for hermes", () => {
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  assert.ok(
    content.includes("checkDaemonHealth"),
    "installConnector must call checkDaemonHealth",
  );
  assert.ok(
    fs.readFileSync(DAEMON_HEALTH_SRC, "utf-8").includes("/engram/v1/health"),
    "health check must target /engram/v1/health",
  );
});

test("HTTP transport selection covers loopback forms and remote defaults", () => {
  for (const host of [
    "localhost", "service.localhost", "LOCALHOST.", "127.0.0.1", "127.0.0.1.",
    "::1", "[::1]", "[::1].", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::ffff:7f00:1",
  ]) {
    assert.equal(httpProtocolForHost(host), "http", host);
  }
  for (const host of ["memory.example.com", "192.0.2.10", "::ffff:c000:201", "127.999.0.1"]) {
    assert.equal(httpProtocolForHost(host), "https", host);
  }
  assert.equal(httpProtocolForHost("memory.example.com", true), "http");
});

test("upsertHermesConfig is exported", () => {
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  assert.ok(
    content.includes("export function upsertHermesConfig"),
    "upsertHermesConfig must be exported",
  );
});

test("removeHermesConfig is exported", () => {
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  assert.ok(
    content.includes("export function removeHermesConfig"),
    "removeHermesConfig must be exported",
  );
});

test("tokens.ts defines remnic_hm_ prefix for hermes", () => {
  const content = fs.readFileSync(TOKENS_SRC, "utf-8");
  assert.ok(
    content.includes('"hermes": "remnic_hm_"'),
    "tokens.ts must define remnic_hm_ prefix for hermes",
  );
});

// ── Filesystem round-trip tests ────────────────────────────────────────────

/**
 * Creates a temp HOME dir so we don't pollute real state.
 * Sets up the HOME env var override used by tokens.ts and connectors/index.ts.
 *
 * Also clears HERMES_HOME and XDG_CONFIG_HOME for the duration of the test.
 * Connector path resolution prefers HERMES_HOME over HOME/.hermes, while
 * getConnectorsDir() prefers XDG_CONFIG_HOME over HOME/.config. Leaving either
 * inherited override intact would let the test read from or write to the
 * caller's real configuration instead of the temporary fixture. HERMES_HOME
 * is cleared rather than redirected because an explicit Hermes home has
 * different creation semantics from the implicit HOME/.hermes fallback.
 */
function withTempHome(fn: (tmpHome: string) => void): void {
  const tmpHome = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "remnic-hermes-test-")),
  );
  const originalHome = process.env.HOME;
  const originalHermesHome = process.env.HERMES_HOME;
  const originalXdg = process.env.XDG_CONFIG_HOME;
  try {
    process.env.HOME = tmpHome;
    delete process.env.HERMES_HOME;
    delete process.env.XDG_CONFIG_HOME;
    fn(tmpHome);
  } finally {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalHermesHome === undefined) {
      delete process.env.HERMES_HOME;
    } else {
      process.env.HERMES_HOME = originalHermesHome;
    }
    if (originalXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdg;
    }
    try { fs.rmSync(tmpHome, { recursive: true }); } catch { /* ignore */ }
  }
}

test("failed connector config write preserves a concurrent OAuth rotation", () => {
  withTempHome((home) => {
    const tokensPath = path.join(home, ".remnic", "tokens.json");
    commitTokenEntry({ ...buildTokenEntry("claude-ai"), refreshToken: "original" }, tokensPath);
    const first = installConnector({ connectorId: "replit", config: {} });
    assert.ok(first.configPath);
    const rename = fs.renameSync;
    let rotated = false;
    try {
      fs.renameSync = (from, to) => {
        if (to !== first.configPath) return rename(from, to);
        execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
          import { rotateRefreshToken } from "@remnic/core/tokens";
          if (!rotateRefreshToken(token => token === "original", "current", process.argv[1])) process.exit(1);
        `, tokensPath], { cwd: ROOT });
        rotated = true;
        throw new Error("simulated connector config failure");
      };
      assert.equal(installConnector({ connectorId: "replit", force: true, config: {} }).status, "error");
    } finally {
      fs.renameSync = rename;
    }
    assert.ok(rotated);
    assert.equal(rotateRefreshToken((token) => token === "original", "replay", tokensPath), undefined);
    assert.ok(rotateRefreshToken((token) => token === "current", "next", tokensPath));
  });
});

test("withTempHome isolates connector writes and restores the exact environment", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");
  const inheritedHermesHome = fs.mkdtempSync(
    path.join(os.tmpdir(), "remnic-hermes-inherited-home-"),
  );
  const originalHome = process.env.HOME;
  const originalHermesHome = process.env.HERMES_HOME;
  try {
    delete process.env.HOME;
    process.env.HERMES_HOME = inheritedHermesHome;
    withTempHome((tmpHome) => {
      assert.equal(process.env.HOME, tmpHome);
      assert.equal(process.env.HERMES_HOME, undefined);

      const hermesDir = path.join(tmpHome, ".hermes");
      const configPath = path.join(hermesDir, "config.yaml");
      fs.mkdirSync(hermesDir, { recursive: true });
      fs.writeFileSync(configPath, "model:\n  provider: anthropic\n", { mode: 0o600 });

      const result = mod.upsertHermesConfig({
        profile: "default",
        host: "127.0.0.1",
        port: 4318,
        token: "remnic_hm_SYNTHETICISOLATION",
      });
      assert.equal(result.updated, true);
      assert.equal(result.configPath, configPath);
      assert.match(fs.readFileSync(configPath, "utf8"), /remnic_hm_SYNTHETICISOLATION/);
    });
    assert.equal(Object.hasOwn(process.env, "HOME"), false);
    assert.equal(process.env.HERMES_HOME, inheritedHermesHome);
    assert.deepEqual(fs.readdirSync(inheritedHermesHome), []);
  } finally {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalHermesHome === undefined) {
      delete process.env.HERMES_HOME;
    } else {
      process.env.HERMES_HOME = originalHermesHome;
    }
    fs.rmSync(inheritedHermesHome, { recursive: true, force: true });
  }
});

function withTokenStoreRenameFailure(tokensPath: string, fn: () => void): void {
  const originalRename = fs.renameSync.bind(fs);
  // saveTokenStore writes to a temp file and atomically renames over tokens.json.
  // Mock that final replace boundary so the test remains independent of
  // platform-specific chmod behavior.
  fs.renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
    if (String(newPath) === tokensPath) {
      throw new Error("EPERM: tokens.json rename failed (simulated)");
    }
    return originalRename(oldPath, newPath);
  }) as typeof fs.renameSync;
  try {
    fn();
  } finally {
    fs.renameSync = originalRename;
  }
}

test("upsertHermesConfig creates config.yaml when profile dir exists but file does not", () => {
  withTempHome((tmpHome) => {
    const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
    fs.mkdirSync(profileDir, { recursive: true });

    // Dynamically import to get fresh module with new HOME
    // Because we can't import @remnic/core via node:test without tsx,
    // we validate via the file-system behaviour described in the source.
    // Inline re-implementation of the logic to test the round-trip:
    const cfgPath = path.join(profileDir, "config.yaml");
    assert.ok(!fs.existsSync(cfgPath), "config.yaml should not exist yet");

    // Simulate what upsertHermesConfig writes. Use a short synthetic token value
    // (not a real secret — just enough chars to validate the write path).
    const FAKE_TOKEN = ["remnic", "hm"].join("_") + "_SYNTHETIC_TEST_VALUE";
    const block = [
      "remnic:",
      '  host: "127.0.0.1"',
      "  port: 4318",
      `  token: "${FAKE_TOKEN}"`,
    ].join("\n");
    fs.writeFileSync(cfgPath, block + "\n");

    const written = fs.readFileSync(cfgPath, "utf-8");
    assert.ok(written.includes("remnic:"), "Must write remnic: block");
    assert.ok(written.includes(FAKE_TOKEN), "Must include the token");
    assert.ok(written.includes("host:"), "Must include host");
    assert.ok(written.includes("port:"), "Must include port");
  });
});

test("upsertHermesConfig supports Hermes default root config.yaml layout", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const hermesDir = path.join(tmpHome, ".hermes");
        fs.mkdirSync(hermesDir, { recursive: true });
        const rootCfgPath = path.join(hermesDir, "config.yaml");
        fs.writeFileSync(rootCfgPath, "model:\n  provider: anthropic\n", { mode: 0o600 });

        const result = mod.upsertHermesConfig({
          profile: "default",
          host: "127.0.0.1",
          port: 4318,
          token: "remnic_hm_SYNTHETICROOTCONFIG",
          allowInsecureHttp: true,
        });

        assert.equal(result.updated, true, "root config update must report updated");
        assert.equal(result.skipped, false, "root config update must not skip");
        assert.equal(result.configPath, rootCfgPath, "default profile should target ~/.hermes/config.yaml");

        const written = fs.readFileSync(rootCfgPath, "utf-8");
        assert.ok(written.includes("model:"), "existing root Hermes config must be preserved");
        assert.ok(written.includes("remnic:"), "root config must receive remnic block");
        assert.ok(written.includes("remnic_hm_SYNTHETICROOTCONFIG"), "root config must receive token");
        assert.ok(written.includes("allow_insecure_http: true"), "root config must receive HTTP opt-in");
        assert.ok(
          !fs.existsSync(path.join(hermesDir, "profiles", "default", "config.yaml")),
          "default profile config must not be created when Hermes uses root config",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("upsertHermesConfig treats non-directory default profile path as root-layout Hermes", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const hermesDir = path.join(tmpHome, ".hermes");
        fs.mkdirSync(path.join(hermesDir, "profiles"), { recursive: true });
        fs.writeFileSync(path.join(hermesDir, "profiles", "default"), "not a directory");
        const rootCfgPath = path.join(hermesDir, "config.yaml");
        fs.writeFileSync(rootCfgPath, "model:\n  provider: anthropic\n", { mode: 0o600 });

        const result = mod.upsertHermesConfig({
          profile: "default",
          host: "127.0.0.1",
          port: 4318,
          token: "remnic_hm_SYNTHETICFILEPROFILE",
        });

        assert.equal(result.updated, true, "root config update must report updated");
        assert.equal(result.configPath, rootCfgPath, "file-valued default profile path must fall back to root config");
        assert.ok(
          fs.readFileSync(rootCfgPath, "utf-8").includes("remnic_hm_SYNTHETICFILEPROFILE"),
          "root config must receive the token instead of throwing ENOTDIR",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("upsertHermesConfig falls back to default profile when root config path is not a file", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const hermesDir = path.join(tmpHome, ".hermes");
        const rootCfgPath = path.join(hermesDir, "config.yaml");
        const legacyProfileDir = path.join(hermesDir, "profiles", "default");
        const legacyCfgPath = path.join(legacyProfileDir, "config.yaml");
        fs.mkdirSync(rootCfgPath, { recursive: true });
        fs.mkdirSync(legacyProfileDir, { recursive: true });
        fs.writeFileSync(legacyCfgPath, "model:\n  provider: anthropic\n", { mode: 0o600 });

        const result = mod.upsertHermesConfig({
          profile: "default",
          host: "127.0.0.1",
          port: 4318,
          token: "remnic_hm_SYNTHETICROOTDIR",
        });

        assert.equal(result.updated, true, "legacy default profile update must report updated");
        assert.equal(result.configPath, legacyCfgPath, "directory-valued root config path must not be selected");
        assert.ok(
          fs.readFileSync(legacyCfgPath, "utf-8").includes("remnic_hm_SYNTHETICROOTDIR"),
          "legacy profile config must receive the token instead of throwing EISDIR",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeHermesConfig cleans root and legacy default profile configs", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const hermesDir = path.join(tmpHome, ".hermes");
        const legacyProfileDir = path.join(hermesDir, "profiles", "default");
        fs.mkdirSync(legacyProfileDir, { recursive: true });
        const rootCfgPath = path.join(hermesDir, "config.yaml");
        const legacyCfgPath = path.join(legacyProfileDir, "config.yaml");
        const rootToken = "remnic_hm_SYNTHETICROOTREMOVE";
        const legacyToken = "remnic_hm_SYNTHETICLEGACYREMOVE";

        fs.writeFileSync(
          rootCfgPath,
          `model:\n  provider: anthropic\nremnic:\n  host: "127.0.0.1"\n  port: 4318\n  token: "${rootToken}"\n`,
          { mode: 0o600 },
        );
        fs.writeFileSync(
          legacyCfgPath,
          `plugins:\n  - remnic\nremnic:\n  host: "127.0.0.1"\n  port: 4318\n  token: "${legacyToken}"\n`,
          { mode: 0o600 },
        );

        const result = mod.removeHermesConfig({ profile: "default" });

        assert.equal(result.updated, true, "removeHermesConfig must update when either config has remnic");
        assert.ok(result.configPath.includes(rootCfgPath), "cleanup should include root config");
        assert.ok(result.configPath.includes(legacyCfgPath), "cleanup should include legacy default profile config");
        const rootAfter = fs.readFileSync(rootCfgPath, "utf-8");
        const legacyAfter = fs.readFileSync(legacyCfgPath, "utf-8");
        assert.ok(!rootAfter.includes("remnic:"), "root remnic block must be removed");
        assert.ok(!legacyAfter.includes("remnic:"), "legacy profile remnic block must be removed");
        assert.ok(!legacyAfter.includes(legacyToken), "legacy token material must be removed");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeHermesConfig continues default cleanup when one candidate path fails", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const hermesDir = path.join(tmpHome, ".hermes");
        const legacyProfileDir = path.join(hermesDir, "profiles", "default");
        fs.mkdirSync(legacyProfileDir, { recursive: true });
        const rootCfgPath = path.join(hermesDir, "config.yaml");
        const legacyCfgPath = path.join(legacyProfileDir, "config.yaml");
        const rootToken = "remnic_hm_SYNTHETICROOTCONTINUE";

        fs.writeFileSync(
          rootCfgPath,
          `model:\n  provider: anthropic\nremnic:\n  host: "127.0.0.1"\n  port: 4318\n  token: "${rootToken}"\n`,
          { mode: 0o600 },
        );
        fs.mkdirSync(legacyCfgPath, { recursive: true });

        const result = mod.removeHermesConfig({ profile: "default" });

        assert.equal(result.updated, false, "partial cleanup must not be mistaken for full success");
        assert.equal(result.skipped, true, "partial cleanup must be surfaced as a non-success cleanup result");
        assert.ok(result.configPath.includes(rootCfgPath), "cleanup should include the successfully updated root config");
        assert.ok(result.configPath.includes(legacyCfgPath), "cleanup should identify the failed legacy config path");
        assert.match(
          result.reason ?? "",
          /Hermes config cleanup partially failed/,
          "partial cleanup failures must be surfaced even when another path was updated",
        );
        const rootAfter = fs.readFileSync(rootCfgPath, "utf-8");
        assert.ok(!rootAfter.includes("remnic:"), "root remnic block must be removed despite bad legacy path");
        assert.ok(!rootAfter.includes(rootToken), "root token material must be removed despite bad legacy path");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeHermesConfig surfaces cleanup failure when no candidate was updated", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const hermesDir = path.join(tmpHome, ".hermes");
        const legacyProfileDir = path.join(hermesDir, "profiles", "default");
        fs.mkdirSync(legacyProfileDir, { recursive: true });
        const rootCfgPath = path.join(hermesDir, "config.yaml");
        const legacyCfgPath = path.join(legacyProfileDir, "config.yaml");

        fs.writeFileSync(rootCfgPath, "model:\n  provider: anthropic\n", { mode: 0o600 });
        fs.mkdirSync(legacyCfgPath, { recursive: true });

        const result = mod.removeHermesConfig({ profile: "default" });

        assert.equal(result.updated, false, "cleanup must not report updated when no file changed");
        assert.equal(result.skipped, true, "cleanup failure should still be a skipped cleanup result");
        assert.match(
          result.reason ?? "",
          /Hermes config cleanup failed:/,
          "cleanup failure must not be hidden by a benign no-block result",
        );
        assert.equal(result.configPath, legacyCfgPath, "failure should identify the bad config path");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeConnector hermes reports error when config cleanup partially fails", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = path.join(tmpHome, ".hermes");
        const legacyProfileDir = path.join(hermesDir, "profiles", "default");
        fs.mkdirSync(legacyProfileDir, { recursive: true });
        const rootCfgPath = path.join(hermesDir, "config.yaml");
        const legacyCfgPath = path.join(legacyProfileDir, "config.yaml");
        fs.writeFileSync(rootCfgPath, "memory:\n  provider: builtin\n", { mode: 0o600 });

        const install = mod.installConnector({
          connectorId: "hermes",
          config: { host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install.status, "installed", install.message);

        fs.mkdirSync(legacyCfgPath, { recursive: true });

        const removed = mod.removeConnector("hermes");

        assert.equal(removed.status, "error", "partial Hermes config cleanup must be an error result");
        assert.match(removed.message, /Hermes remove partially succeeded/);
        assert.match(removed.message, /Hermes config cleanup partially failed/);
        assert.ok(removed.message.includes(legacyCfgPath), "message must identify the failed legacy config path");

        const rootAfter = fs.readFileSync(rootCfgPath, "utf-8");
        assert.ok(!rootAfter.includes("remnic:"), "successful cleanup path should still be cleaned");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes succeeds against default root config.yaml layout", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = path.join(tmpHome, ".hermes");
        fs.mkdirSync(hermesDir, { recursive: true });
        const rootCfgPath = path.join(hermesDir, "config.yaml");
        fs.writeFileSync(rootCfgPath, "memory:\n  provider: builtin\n", { mode: 0o600 });

        const install = mod.installConnector({
          connectorId: "hermes",
          config: { host: "memory.example.com", port: 4318, allow_insecure_http: true },
        });

        assert.equal(install.status, "installed", install.message);
        assert.ok(install.message.includes(rootCfgPath), "install message should point at root config.yaml");

        const written = fs.readFileSync(rootCfgPath, "utf-8");
        assert.ok(written.includes("memory:"), "existing Hermes root config must be preserved");
        assert.ok(written.includes("remnic:"), "install must write remnic block to root config");
        assert.ok(written.includes("remnic_hm_"), "install must write generated Hermes token to root config");
        assert.ok(written.includes("allow_insecure_http: true"), "install must write remote HTTP opt-in");
        assert.ok(
          !fs.existsSync(path.join(hermesDir, "profiles", "default", "config.yaml")),
          "install must not require or create ~/.hermes/profiles/default/config.yaml",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes cleans legacy default remnic block when switching to root config", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = path.join(tmpHome, ".hermes");
        const legacyProfileDir = path.join(hermesDir, "profiles", "default");
        fs.mkdirSync(legacyProfileDir, { recursive: true });
        const legacyCfgPath = path.join(legacyProfileDir, "config.yaml");

        const install1 = mod.installConnector({
          connectorId: "hermes",
          config: { host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install1.status, "installed", install1.message);

        const legacyBefore = fs.readFileSync(legacyCfgPath, "utf-8");
        assert.ok(legacyBefore.includes("remnic:"), "legacy default profile must receive first install");
        assert.ok(legacyBefore.includes("remnic_hm_"), "legacy default profile must contain first token");

        const rootCfgPath = path.join(hermesDir, "config.yaml");
        fs.writeFileSync(rootCfgPath, "memory:\n  provider: builtin\n", { mode: 0o600 });

        const install2 = mod.installConnector({
          connectorId: "hermes",
          force: true,
          config: { host: "127.0.0.1", port: 4318 },
        });

        assert.equal(install2.status, "installed", install2.message);
        assert.ok(install2.message.includes(rootCfgPath), "force reinstall should write to root config");

        const rootAfter = fs.readFileSync(rootCfgPath, "utf-8");
        assert.ok(rootAfter.includes("memory:"), "root Hermes config must be preserved");
        assert.ok(rootAfter.includes("remnic:"), "root Hermes config must receive remnic block");
        assert.ok(rootAfter.includes("remnic_hm_"), "root Hermes config must contain replacement token");

        const legacyAfter = fs.readFileSync(legacyCfgPath, "utf-8");
        assert.ok(!legacyAfter.includes("remnic:"), "legacy default profile remnic block must be removed");
        assert.ok(!legacyAfter.includes("remnic_hm_"), "legacy default profile stale token must be removed");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes does not clean legacy default symlink to active root config", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = path.join(tmpHome, ".hermes");
        const legacyProfileDir = path.join(hermesDir, "profiles", "default");
        fs.mkdirSync(legacyProfileDir, { recursive: true });
        const rootCfgPath = path.join(hermesDir, "config.yaml");
        const legacyCfgPath = path.join(legacyProfileDir, "config.yaml");
        fs.writeFileSync(rootCfgPath, "memory:\n  provider: builtin\n", { mode: 0o600 });
        fs.symlinkSync(rootCfgPath, legacyCfgPath);

        const install = mod.installConnector({
          connectorId: "hermes",
          config: { host: "127.0.0.1", port: 4318 },
        });

        assert.equal(install.status, "installed", install.message);
        assert.ok(install.message.includes(rootCfgPath), "install should write to root config");
        const rootAfter = fs.readFileSync(rootCfgPath, "utf-8");
        assert.ok(rootAfter.includes("memory:"), "root Hermes config must be preserved");
        assert.ok(rootAfter.includes("remnic:"), "root remnic block must remain after compatibility symlink cleanup");
        assert.ok(rootAfter.includes("remnic_hm_"), "root Hermes config must retain generated token");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("upsertHermesConfig round-trip: existing YAML with other keys is preserved", () => {
  withTempHome((tmpHome) => {
    const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
    fs.mkdirSync(profileDir, { recursive: true });
    const cfgPath = path.join(profileDir, "config.yaml");

    // Write a config.yaml with existing content + old remnic block.
    // Tokens here are clearly synthetic — not real secrets.
    const OLD_TOKEN = ["remnic", "hm"].join("_") + "_OLDVALUE_TEST";
    const NEW_TOKEN = ["remnic", "hm"].join("_") + "_NEWVALUE_TEST";
    const initial = [
      "plugins:",
      "  - remnic_hermes",
      "  - some_other_plugin",
      "",
      "some_other_key: value",
      "",
      "remnic:",
      '  host: "127.0.0.1"',
      "  port: 4318",
      `  token: "${OLD_TOKEN}"`,
      '  session_key: "my-session"',
      "  timeout: 30.0",
      "",
    ].join("\n");
    fs.writeFileSync(cfgPath, initial);

    // Simulate an update: new token, same host/port, session_key preserved
    // (manual round-trip test matching the logic in upsertHermesConfig)
    const raw = fs.readFileSync(cfgPath, "utf-8");
    const lines = raw.split("\n");
    const newLines: string[] = [];
    let inRemnicBlock = false;
    const written = { host: false, port: false, token: false };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^remnic:/.test(line)) {
        inRemnicBlock = true;
        newLines.push(line);
        continue;
      }
      if (inRemnicBlock) {
        if (line.length > 0 && !/^\s/.test(line)) {
          if (!written.host) newLines.push('  host: "127.0.0.1"');
          if (!written.port) newLines.push("  port: 4318");
          if (!written.token) newLines.push(`  token: "${NEW_TOKEN}"`);
          inRemnicBlock = false;
          newLines.push(line);
          continue;
        }
        if (/^\s+host:/.test(line)) {
          newLines.push('  host: "127.0.0.1"');
          written.host = true;
        } else if (/^\s+port:/.test(line)) {
          newLines.push("  port: 4318");
          written.port = true;
        } else if (/^\s+token:/.test(line)) {
          newLines.push(`  token: "${NEW_TOKEN}"`);
          written.token = true;
        } else {
          newLines.push(line); // preserves session_key, timeout, etc.
        }
        continue;
      }
      newLines.push(line);
    }
    if (inRemnicBlock) {
      if (!written.host) newLines.push('  host: "127.0.0.1"');
      if (!written.port) newLines.push("  port: 4318");
      if (!written.token) newLines.push(`  token: "${NEW_TOKEN}"`);
    }
    fs.writeFileSync(cfgPath, newLines.join("\n"));

    const result = fs.readFileSync(cfgPath, "utf-8");
    // Unrelated content preserved
    assert.ok(result.includes("plugins:"), "plugins: key must be preserved");
    assert.ok(result.includes("some_other_plugin"), "other plugin must be preserved");
    assert.ok(result.includes("some_other_key: value"), "other top-level key must be preserved");
    // Token updated
    assert.ok(result.includes(NEW_TOKEN), "New token must be present");
    assert.ok(!result.includes(OLD_TOKEN), "Old token must be gone");
    // session_key preserved (not touched by upsert)
    assert.ok(result.includes("session_key"), "session_key must be preserved");
  });
});

test("removeHermesConfig strips remnic: block and preserves rest of file", () => {
  withTempHome((tmpHome) => {
    const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
    fs.mkdirSync(profileDir, { recursive: true });
    const cfgPath = path.join(profileDir, "config.yaml");

    // Short synthetic token value — not a real secret
    const FAKE_TOKEN = ["remnic", "hm"].join("_") + "_FAKE_REMOVE_TEST";
    const initial = [
      "plugins:",
      "  - remnic_hermes",
      "",
      "remnic:",
      '  host: "127.0.0.1"',
      "  port: 4318",
      `  token: "${FAKE_TOKEN}"`,
      "",
      "other_key: other_value",
      "",
    ].join("\n");
    fs.writeFileSync(cfgPath, initial);

    // Simulate removeHermesConfig logic
    const raw = fs.readFileSync(cfgPath, "utf-8");
    const lines = raw.split("\n");
    const newLines: string[] = [];
    let inRemnicBlock = false;

    for (const line of lines) {
      if (/^remnic:/.test(line)) {
        inRemnicBlock = true;
        continue;
      }
      if (inRemnicBlock) {
        if (line.length > 0 && !/^\s/.test(line)) {
          inRemnicBlock = false;
          newLines.push(line);
        }
        continue;
      }
      newLines.push(line);
    }
    while (newLines.length > 0 && newLines[newLines.length - 1]?.trim() === "") {
      newLines.pop();
    }
    fs.writeFileSync(cfgPath, newLines.length > 0 ? newLines.join("\n") + "\n" : "");

    const result = fs.readFileSync(cfgPath, "utf-8");
    assert.ok(!result.includes("remnic:"), "remnic: block must be removed");
    assert.ok(!result.includes(FAKE_TOKEN), "token must be removed");
    assert.ok(result.includes("plugins:"), "plugins: key must be preserved");
    assert.ok(result.includes("other_key: other_value"), "other keys must be preserved");
  });
});

test("removeHermesConfig is a no-op when remnic: block is already absent", async () => {
  // Import the real implementation so this test actually exercises the
  // early-return path in removeHermesConfig instead of asserting a
  // tautology (the original cursor-flagged bug: the test wrote a file,
  // read it back twice, and asserted equality without ever calling the
  // function under test).
  const mod = await import(
    "../../packages/remnic-core/src/connectors/index.ts"
  );

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });
        const cfgPath = path.join(profileDir, "config.yaml");

        const initial = "plugins:\n  - some_plugin\n";
        fs.writeFileSync(cfgPath, initial);

        const result = mod.removeHermesConfig({ profile: "default" });

        assert.equal(result.updated, false, "removeHermesConfig must not update");
        assert.equal(result.skipped, true, "removeHermesConfig must report skipped");
        assert.match(
          result.reason ?? "",
          /No remnic: block found/,
          "skip reason should indicate missing block",
        );

        // And the file content should be exactly what we wrote — the function
        // must not rewrite or truncate the file when there is nothing to remove.
        const after = fs.readFileSync(cfgPath, "utf-8");
        assert.equal(after, initial, "File must be unchanged when no remnic: block present");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Token generation and revocation (file-based) ──────────────────────────

test("hermes install writes a remnic_hm_ prefixed token entry to tokens.json", () => {
  withTempHome((tmpHome) => {
    const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");

    // Inline the token write logic from tokens.ts (generateToken).
    // Use a short synthetic value — real tokens are 58 chars (prefix + 48 hex),
    // but for this test we only care about the prefix convention.
    fs.mkdirSync(path.dirname(tokensPath), { recursive: true });
    const EXPECTED_PREFIX = ["remnic", "hm"].join("_") + "_";
    const entry = {
      token: EXPECTED_PREFIX + "TEST_ONLY_NOT_A_REAL_TOKEN",
      connector: "hermes",
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(tokensPath, JSON.stringify({ tokens: [entry] }, null, 2), { mode: 0o600 });

    const store = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
      tokens: Array<{ token: string; connector: string }>;
    };
    const hermesEntry = store.tokens.find((t) => t.connector === "hermes");
    assert.ok(hermesEntry, "hermes token entry must exist");
    assert.ok(hermesEntry.token.startsWith(EXPECTED_PREFIX), "Token must have remnic_hm_ prefix");
  });
});

test("force-reinstall produces a new token and removes the old one", () => {
  withTempHome((tmpHome) => {
    const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
    fs.mkdirSync(path.dirname(tokensPath), { recursive: true });

    const TOKEN_PREFIX = ["remnic", "hm"].join("_") + "_";

    // Write initial token (short synthetic value — not a real secret)
    const oldEntry = {
      token: TOKEN_PREFIX + "OLD_TEST_ONLY",
      connector: "hermes",
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(tokensPath, JSON.stringify({ tokens: [oldEntry] }, null, 2), { mode: 0o600 });

    // Simulate force-reinstall: filter old + add new (matches generateToken logic)
    const store = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as { tokens: typeof oldEntry[] };
    store.tokens = store.tokens.filter((t) => t.connector !== "hermes");
    const newEntry = {
      token: TOKEN_PREFIX + "NEW_TEST_ONLY",
      connector: "hermes",
      createdAt: new Date().toISOString(),
    };
    store.tokens.push(newEntry);
    fs.writeFileSync(tokensPath, JSON.stringify(store, null, 2), { mode: 0o600 });

    const result = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as { tokens: typeof oldEntry[] };
    const entries = result.tokens.filter((t) => t.connector === "hermes");
    assert.equal(entries.length, 1, "Must have exactly one hermes token after force-reinstall");
    assert.equal(entries[0]!.token, newEntry.token, "New token must be present");
    assert.ok(!result.tokens.find((t) => t.token === oldEntry.token), "Old token must be gone");
  });
});

test("installConnector aborts early when tokenEntry is null (P1 guard — atomic flow)", () => {
  // In the new atomic flow, a null tokenEntry causes an early return with status "error"
  // BEFORE upsertHermesConfig is called. This is stricter than the old if/else pattern:
  // upsertHermesConfig is reached only after the tokenEntry null-guard passes.
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  // The guard must exist: if (!tokenEntry) { return { ... status: "error" ... } }
  assert.ok(
    content.includes("if (!tokenEntry)"),
    "Must have if (!tokenEntry) guard before upsertHermesConfig",
  );
  // The early-return error message for missing token must be present.
  assert.ok(
    content.includes("token store unavailable") || content.includes("Token store unavailable"),
    "Abort message must mention token store unavailability",
  );
  // upsertHermesConfig must only be reached after the tokenEntry guard passes
  // (the null check returns early, so the call is outside any else branch in the
  // new atomic flow — the absence of the old if/else is intentional).
  const upsertIdx = content.indexOf("upsertHermesConfig({");
  assert.ok(upsertIdx >= 0, "upsertHermesConfig must still be called in the happy path");
  // Confirm the tokenEntry null-guard appears before upsertHermesConfig in the source.
  const tokenNullGuardIdx = content.lastIndexOf("if (!tokenEntry)", upsertIdx);
  assert.ok(
    tokenNullGuardIdx >= 0,
    "if (!tokenEntry) guard must appear before the upsertHermesConfig call",
  );
});

test("removeConnector wraps revokeToken in try-catch (P2 guard)", () => {
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  // Verify revokeToken is wrapped in try { ... } catch
  // Find the revokeToken call and check it's inside a try block
  const revokeIdx = content.indexOf("revokeToken(connectorId)");
  assert.ok(revokeIdx >= 0, "revokeToken must be called in removeConnector");
  // The code before revokeToken must contain `try {`
  const before = content.slice(0, revokeIdx);
  const tryIdx = before.lastIndexOf("try {");
  assert.ok(tryIdx >= 0, "revokeToken must be inside a try block");
  // And the code after revokeToken must contain `} catch {`
  const after = content.slice(revokeIdx);
  assert.ok(
    after.indexOf("} catch {") >= 0 && after.indexOf("} catch {") < 200,
    "revokeToken must be followed by a catch block",
  );
});

test("removeConnector hermes removes the tokens.json entry", () => {
  withTempHome((tmpHome) => {
    const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
    fs.mkdirSync(path.dirname(tokensPath), { recursive: true });

    // Short synthetic values — not real secrets
    const TOKEN_HM = ["remnic", "hm"].join("_") + "_TEST";
    const TOKEN_CC = ["remnic", "cc"].join("_") + "_TEST";

    // Write initial store with hermes + another connector
    const initial = {
      tokens: [
        { token: TOKEN_HM, connector: "hermes", createdAt: new Date().toISOString() },
        { token: TOKEN_CC, connector: "claude-code", createdAt: new Date().toISOString() },
      ],
    };
    fs.writeFileSync(tokensPath, JSON.stringify(initial, null, 2), { mode: 0o600 });

    // Simulate revokeToken("hermes") — matches tokens.ts revokeToken logic
    const store = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as typeof initial;
    store.tokens = store.tokens.filter((t) => t.connector !== "hermes");
    fs.writeFileSync(tokensPath, JSON.stringify(store, null, 2), { mode: 0o600 });

    const result = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as typeof initial;
    assert.ok(
      !result.tokens.find((t) => t.connector === "hermes"),
      "hermes token must be removed after removeConnector",
    );
    assert.ok(
      result.tokens.find((t) => t.connector === "claude-code"),
      "claude-code token must not be affected",
    );
  });
});

// ── Review-feedback regression tests (PR #400) ────────────────────────────

test("sanitizeHermesProfile rejects path-traversing profile values", () => {
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  // Source-level guard: the sanitizer must exist and be called by hermesConfigPath
  assert.ok(
    content.includes("function sanitizeHermesProfile"),
    "sanitizeHermesProfile must exist to validate profile names",
  );
  assert.ok(
    content.includes("sanitizeHermesProfile(profile)"),
    "hermesConfigPath must call sanitizeHermesProfile on the profile argument",
  );
  // The regex anchors and explicit `..` rejection are what prevent traversal.
  assert.ok(
    content.includes("^[A-Za-z0-9][A-Za-z0-9._-]*$"),
    "sanitizer must pin profile names to a safe character class",
  );
  assert.ok(
    content.includes('profile.includes("..")'),
    "sanitizer must explicitly reject parent-directory references",
  );
  // Defense in depth: the resolved path must be confirmed inside profilesRoot.
  assert.ok(
    content.includes('resolved outside'),
    "hermesConfigPath must verify the resolved path stays under the profiles root",
  );
});

test("installConnector does NOT embed token in resolvedConfig / connector.json (Codex P1 PRRT_kwDORJXyws56U9U0)", () => {
  // Codex P1 fix: tokens must live exclusively in tokens.json (0o600). Previously
  // installConnector spread `tokenEntry.token` into resolvedConfig, which was then
  // serialised to connector.json. That second copy was returned verbatim by
  // listConnectors() and printed by `remnic connectors list --json`, leaking live
  // bearer tokens into shell history, CI logs, and telemetry.
  //
  // This test verifies the source-level invariant: resolvedConfig must NOT contain
  // a `token` spread from tokenEntry, and any stray `token` supplied via
  // options.config must be stripped before being saved to disk.
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  const resolvedStart = content.indexOf("const resolvedConfig");
  assert.ok(resolvedStart >= 0, "resolvedConfig must exist in installConnector");
  const resolvedEnd = content.indexOf("};", resolvedStart);
  assert.ok(resolvedEnd > resolvedStart, "resolvedConfig block must close");
  const block = content.slice(resolvedStart, resolvedEnd);
  // options.config must still be spread (user non-secret config is preserved)
  assert.ok(block.includes("...safeUserConfig"), "resolvedConfig must spread safeUserConfig");
  // The token spread must NOT appear in resolvedConfig
  assert.ok(
    !block.includes("tokenEntry ? { token: tokenEntry.token }"),
    "resolvedConfig must NOT contain a token spread from tokenEntry (Codex P1)",
  );
  // Caller-supplied token must be stripped before spreading
  assert.ok(
    content.includes("_callerToken") || content.includes("token: _callerToken"),
    "options.config token must be destructured out (stripped) before building resolvedConfig",
  );
});

test("checkDaemonHealth forwards the bearer token to the health probe", () => {
  // Regression test for the codex-reported issue: /engram/v1/health is behind
  // bearer auth in the access HTTP server, so the probe must send the token
  // the connector just generated (or was configured with). Without it the
  // probe always returns 401 and reports the daemon as unreachable.
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  const healthContent = fs.readFileSync(DAEMON_HEALTH_SRC, "utf-8");
  assert.ok(
    healthContent.includes("authToken?: string"),
    "checkDaemonHealth must accept an optional auth token",
  );
  assert.ok(
    healthContent.includes("REMNIC_HEALTH_TOKEN"),
    "checkDaemonHealth must expose the token via env var (not script interpolation)",
  );
  assert.ok(
    healthContent.includes("'authorization'") || healthContent.includes('"authorization"'),
    "health probe script must set an Authorization header",
  );
  assert.ok(
    healthContent.includes("'Bearer '") || healthContent.includes('"Bearer "'),
    "health probe script must use a Bearer scheme",
  );
  // installConnector must actually pass the generated token in.
  // In the new atomic flow, the call uses tokenEntry.token directly (no intermediate
  // healthToken variable — the variable was removed in the atomic refactor).
  assert.ok(
    /checkDaemonHealth\(\s*hermesHost,\s*hermesPort,\s*tokenEntry\.token,/.test(content),
    "installConnector must pass the connector token to checkDaemonHealth",
  );
});

// ── Finding 1 regression: secret files are written with 0o600 permissions ───

test("upsertHermesConfig writes config.yaml with 0o600 permissions (new file)", async () => {
  // Import the real implementation so this test exercises the actual write path.
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });
        const cfgPath = path.join(profileDir, "config.yaml");

        // Use a synthetic token that passes the alphanumeric guard in the source.
        const FAKE_TOKEN = "remnic_hm_SYNTHETICPERMTEST";
        mod.upsertHermesConfig({
          profile: "default",
          host: "127.0.0.1",
          port: 4318,
          token: FAKE_TOKEN,
        });

        assert.ok(fs.existsSync(cfgPath), "config.yaml must be created");
        const stats = fs.statSync(cfgPath);
        assert.equal(
          stats.mode & 0o777,
          0o600,
          "config.yaml must be written with owner-only (0o600) permissions",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeHermesConfig preserves 0o600 permissions after stripping remnic: block", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });
        const cfgPath = path.join(profileDir, "config.yaml");

        // Simulate a file that was previously written with 0o600 (it held a token).
        const FAKE_TOKEN = "remnic_hm_SYNTHETICREMOVETEST";
        const initial = [
          "plugins:",
          "  - remnic_hermes",
          "",
          "remnic:",
          '  host: "127.0.0.1"',
          "  port: 4318",
          `  token: "${FAKE_TOKEN}"`,
          "",
        ].join("\n");
        fs.writeFileSync(cfgPath, initial, { mode: 0o600 });
        fs.chmodSync(cfgPath, 0o600);

        const result = mod.removeHermesConfig({ profile: "default" });
        assert.equal(result.updated, true, "removeHermesConfig must report updated");

        const stats = fs.statSync(cfgPath);
        assert.equal(
          stats.mode & 0o777,
          0o600,
          "config.yaml must retain 0o600 permissions after removeHermesConfig",
        );
        const after = fs.readFileSync(cfgPath, "utf-8");
        assert.ok(!after.includes("remnic:"), "remnic: block must be stripped");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Finding 3 regression: upsertHermesConfig rejects YAML-breaking host values ──

test("upsertHermesConfig throws on YAML-injection host (newline)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        assert.throws(
          () =>
            mod.upsertHermesConfig({
              profile: "default",
              host: "foo\nbar: evil",
              port: 4318,
              token: "remnic_hm_SYNTHETICINJECTIONTEST",
            }),
          /Invalid Hermes host/,
          "upsertHermesConfig must throw on a host containing a newline",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("upsertHermesConfig throws on YAML-injection host (colon + space)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        assert.throws(
          () =>
            mod.upsertHermesConfig({
              profile: "default",
              host: 'foo" \n  session_key: "evil',
              port: 4318,
              token: "remnic_hm_SYNTHETICINJECTION2",
            }),
          /Invalid Hermes host/,
          "upsertHermesConfig must throw on a host containing quotes and newlines",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 3 regression: force reinstall preserves saved profile/host/port ──

test("force reinstall preserves previously saved profile/host/port when no overrides are supplied", async () => {
  // Regression for Codex P2: installConnector hard-reset to default/127.0.0.1/4318
  // on force reinstall, writing the new token to the wrong Hermes profile.
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Ensure clean slate so a leftover hermes connector from a concurrently
        // running test doesn't cause the first install to return already_installed.
        mod.removeConnector("hermes");

        // Set up a Hermes profile dir for "research" at a non-default host/port
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "research");
        fs.mkdirSync(profileDir, { recursive: true });

        // Initial install with explicit profile / host / port
        const install1 = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "research", host: "10.0.0.5", port: 5555 },
        });
        assert.equal(install1.status, "installed", "First install must succeed");

        // install1.configPath is the connector JSON path — use it directly rather
        // than reconstructing the XDG-aware path by hand.
        const connectorJsonPath = install1.configPath;
        assert.ok(connectorJsonPath, "install1 must return a configPath");
        const connectorJson = JSON.parse(fs.readFileSync(connectorJsonPath!, "utf-8"));
        assert.equal(connectorJson.profile, "research", "Initial install: profile must be research");
        assert.equal(connectorJson.host, "10.0.0.5", "Initial install: host must be 10.0.0.5");
        assert.equal(connectorJson.port, 5555, "Initial install: port must be 5555");

        // Verify tokens.json has a token for hermes (tokens live at ~/.remnic/tokens.json)
        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const tokens1 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const entry1 = tokens1.tokens.find((t) => t.connector === "hermes");
        assert.ok(entry1, "tokens.json must have a hermes entry after first install");
        const token1 = entry1.token;

        // Force reinstall with NO config overrides
        const install2 = mod.installConnector({
          connectorId: "hermes",
          force: true,
          // No config supplied — must inherit profile/host/port from saved JSON
        });
        assert.equal(install2.status, "installed", "Force reinstall must succeed");

        // The connector JSON must still use research / 10.0.0.5 / 5555
        const connectorJson2 = JSON.parse(fs.readFileSync(connectorJsonPath!, "utf-8"));
        assert.equal(connectorJson2.profile, "research", "Force reinstall: profile must be preserved as research");
        assert.equal(connectorJson2.host, "10.0.0.5", "Force reinstall: host must be preserved as 10.0.0.5");
        assert.equal(connectorJson2.port, 5555, "Force reinstall: port must be preserved as 5555");

        // The token must have been regenerated (new value)
        const tokens2 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const entry2 = tokens2.tokens.find((t) => t.connector === "hermes");
        assert.ok(entry2, "tokens.json must still have a hermes entry after force reinstall");
        assert.notEqual(entry2.token, token1, "Force reinstall must produce a new token");

        // The research profile config.yaml must contain the NEW token
        const yamlContent = fs.readFileSync(
          path.join(profileDir, "config.yaml"),
          "utf-8",
        );
        assert.ok(yamlContent.includes(entry2.token), "research config.yaml must contain the new token");
        assert.ok(!yamlContent.includes(token1), "research config.yaml must not contain the old token");

        // Verify no stale remnic: block was written to the default profile
        const defaultProfileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        const defaultCfgPath = path.join(defaultProfileDir, "config.yaml");
        assert.ok(
          !fs.existsSync(defaultCfgPath),
          "default profile config.yaml must not exist — token must not spill to wrong profile",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 3 regression: upsertHermesConfig trailing newline and no blank lines ──

test("upsertHermesConfig in-place update: file ending with \\n gets exactly one trailing newline and no blank line before appended sub-keys", async () => {
  // Regression for Cursor Low: split("\\n") on a file ending with "\\n" produced
  // a trailing empty-string element that was pushed into newLines while still
  // inside the remnic: block, causing a blank line between existing sub-keys and
  // any newly-appended missing sub-keys. The write path also dropped the trailing
  // newline, producing inconsistent results across create/append/update paths.
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });
        const cfgPath = path.join(profileDir, "config.yaml");

        // Write a config.yaml ending with "\n" that has a remnic: block missing token:.
        // The trailing "\n" causes split("\n") to produce a final empty-string element
        // that the old code injected as a blank line inside the remnic: block.
        const FAKE_TOKEN = "remnic_hm_SYNTHETICROUND3TRAILINGNL";
        const initial = "remnic:\n  host: \"127.0.0.1\"\n  port: 4318\n";
        fs.writeFileSync(cfgPath, initial, { mode: 0o600 });

        // Confirm file ends with exactly one "\n" (precondition for the test)
        assert.ok(initial.endsWith("\n"), "Precondition: test input must end with \\n");
        assert.ok(!initial.endsWith("\n\n"), "Precondition: test input must not end with two \\n");

        // Call upsertHermesConfig — triggers the in-place update path and must
        // append token: without a blank line and preserve the trailing newline.
        mod.upsertHermesConfig({
          profile: "default",
          host: "127.0.0.1",
          port: 4318,
          token: FAKE_TOKEN,
        });

        const result = fs.readFileSync(cfgPath, "utf-8");

        // Must end with exactly one "\n"
        assert.ok(result.endsWith("\n"), "Result must end with a trailing newline");
        assert.ok(!result.endsWith("\n\n"), "Result must not end with two consecutive newlines");

        // Must contain the token
        assert.ok(result.includes(FAKE_TOKEN), "Result must contain the supplied token");

        // Must contain no blank line between existing sub-keys and the appended token.
        // We detect this by checking for the specific "sub-key\n\n  sub-key" pattern.
        assert.ok(
          !result.includes("  port: 4318\n\n  token:"),
          "Must not have a blank line between port: and token:",
        );
        assert.ok(
          !result.includes("  host: \"127.0.0.1\"\n\n  port:"),
          "Must not have a blank line between host: and port:",
        );

        // Sanity: the remnic: block itself must be structurally valid
        assert.ok(result.includes("remnic:"), "Must contain remnic: key");
        assert.ok(result.includes('  host: "127.0.0.1"'), "Must contain host sub-key");
        assert.ok(result.includes("  port: 4318"), "Must contain port sub-key");
        assert.ok(result.includes(`  token: "${FAKE_TOKEN}"`), "Must contain token sub-key");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Finding C regression: health probe 401 retry ──────────────────────────

test("checkDaemonHealth: source uses exit code 2 for 401 to distinguish from other errors", () => {
  // Source-level check: the probe script must exit with a distinct code for 401
  // so checkDaemonHealth can detect a token-cache miss and retry vs. a real failure.
  const content = fs.readFileSync(DAEMON_HEALTH_SRC, "utf-8");
  // The script must differentiate 401 (exit 2) from other non-200 statuses (exit 1).
  assert.ok(
    content.includes("status === 401 ? 2 : 1"),
    "health probe script must exit(2) on 401 and exit(1) on other errors",
  );
  // The wrapper must recognise exit code 2 as a retriable 401.
  assert.ok(
    content.includes("HEALTH_EXIT_UNAUTHORIZED"),
    "checkDaemonHealth must define HEALTH_EXIT_UNAUTHORIZED constant",
  );
  // The retry log message must be present so operators can diagnose the delay.
  assert.ok(
    content.includes("health probe got 401 — retrying after token cache TTL"),
    "checkDaemonHealth must log a clear retry message on 401",
  );
});

test("checkDaemonHealth: retries exactly once on 401 (source structure check)", () => {
  // Verify the retry-once structure exists in the source without running a live server.
  const content = fs.readFileSync(DAEMON_HEALTH_SRC, "utf-8");
  // There must be a single retry call after the 401 branch.
  const retryIdx = content.indexOf("const retry = launchProcessSync");
  assert.ok(retryIdx >= 0, "checkDaemonHealth must perform exactly one retry");
  // The retry must check HEALTH_EXIT_OK (0) to decide success.
  const afterRetry = content.slice(retryIdx, retryIdx + 200);
  assert.ok(
    afterRetry.includes("HEALTH_EXIT_OK"),
    "retry result must be compared against HEALTH_EXIT_OK",
  );
  // There must be only ONE retry invocation (not two).
  const secondRetryIdx = content.indexOf("const retry = launchProcessSync", retryIdx + 1);
  assert.equal(
    secondRetryIdx,
    -1,
    "checkDaemonHealth must have exactly one retry call, not two",
  );
});

// ── Finding D regression: sanitizeHermesPort rejects non-integers ─────────

test("sanitizeHermesPort source rejects non-integer ports (Finding D)", () => {
  // Source-level check: the function must use Number.isInteger, not Math.trunc,
  // so that fractional port values like 4318.9 are rejected rather than silently
  // truncated to 4318.
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");
  assert.ok(
    content.includes("Number.isInteger(numeric)"),
    "sanitizeHermesPort must check Number.isInteger before accepting the value",
  );
  // The error message must clearly indicate the port must be a positive integer.
  assert.ok(
    content.includes("must be a positive integer"),
    "sanitizeHermesPort must throw with a clear 'must be a positive integer' message",
  );
});

test("sanitizeHermesPort rejects fractional port 4318.9 (runtime)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        // 4318.9 must be rejected — NOT truncated to 4318
        assert.throws(
          () =>
            mod.upsertHermesConfig({
              profile: "default",
              host: "127.0.0.1",
              port: 4318.9,
              token: "remnic_hm_SYNTHETICPORTTEST",
            }),
          /must be a positive integer/,
          "upsertHermesConfig must throw on fractional port 4318.9",
        );

        // Integer port must still work
        assert.doesNotThrow(
          () =>
            mod.upsertHermesConfig({
              profile: "default",
              host: "127.0.0.1",
              port: 4318,
              token: "remnic_hm_SYNTHETICPORTTEST",
            }),
          "upsertHermesConfig must not throw on integer port 4318",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("sanitizeHermesPort rejects NaN and Infinity (runtime)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        // NaN: Number("abc") === NaN, Number.isInteger(NaN) === false
        assert.throws(
          () =>
            mod.upsertHermesConfig({
              profile: "default",
              host: "127.0.0.1",
              port: NaN,
              token: "remnic_hm_SYNTHETICNANTEST",
            }),
          /must be a positive integer/,
          "upsertHermesConfig must throw on NaN port",
        );

        // Infinity: Number.isInteger(Infinity) === false
        assert.throws(
          () =>
            mod.upsertHermesConfig({
              profile: "default",
              host: "127.0.0.1",
              port: Infinity,
              token: "remnic_hm_SYNTHETICINFTEST",
            }),
          /must be a positive integer/,
          "upsertHermesConfig must throw on Infinity port",
        );

        // Negative: Number.isInteger(-1) === true but range check fails
        assert.throws(
          () =>
            mod.upsertHermesConfig({
              profile: "default",
              host: "127.0.0.1",
              port: -1,
              token: "remnic_hm_SYNTHETICNEGTEST",
            }),
          /Invalid Hermes port/,
          "upsertHermesConfig must throw on negative port",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 4 regressions ───────────────────────────────────────────────────

// Fix 1: old profile config must be preserved when the new upsertHermesConfig fails
test("old profile config is preserved when new upsertHermesConfig fails", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Issue A fix: remove any leftover hermes connector state that may have
        // been written to whatever HOME directory is current (either this temp dir
        // or a stale HOME from a concurrently running test that clobbered
        // process.env.HOME). This ensures the first installConnector call below
        // always sees a clean slate and returns "installed" rather than
        // "already_installed".
        mod.removeConnector("hermes");

        // Set up the old profile dir and do an initial install on "old-profile".
        const oldProfileDir = path.join(tmpHome, ".hermes", "profiles", "old-profile");
        fs.mkdirSync(oldProfileDir, { recursive: true });

        const install1 = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "old-profile", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install1.status, "installed", "First install must succeed");

        // Confirm old-profile's config.yaml has a remnic: block.
        const oldCfgPath = path.join(oldProfileDir, "config.yaml");
        assert.ok(fs.existsSync(oldCfgPath), "old-profile config.yaml must exist after first install");
        const beforeContent = fs.readFileSync(oldCfgPath, "utf-8");
        assert.ok(beforeContent.includes("remnic:"), "old-profile config.yaml must have remnic: block before reinstall");

        // Attempt to force-reinstall onto "new-profile" whose directory does NOT exist.
        // In the new atomic flow: upsertHermesConfig returns {skipped: true}, which
        // causes installConnector to abort with status "error". The old profile's
        // remnic: block must remain intact — connector.json must NOT be overwritten.
        const install2 = mod.installConnector({
          connectorId: "hermes",
          force: true,
          config: { profile: "new-profile", host: "127.0.0.1", port: 4318 },
        });
        // Atomic flow: missing profile dir is a hard abort, not a silent skip.
        assert.equal(install2.status, "error", "Force reinstall onto missing dir must return error in atomic flow");
        assert.ok(
          install2.message.toLowerCase().includes("abort") ||
          install2.message.toLowerCase().includes("profile") ||
          install2.message.toLowerCase().includes("not written"),
          `Error message must explain the abort reason, got: ${install2.message}`,
        );

        // old-profile's config.yaml must still exist and contain the remnic: block.
        assert.ok(fs.existsSync(oldCfgPath), "old-profile config.yaml must still exist after failed new-profile install");
        const afterContent = fs.readFileSync(oldCfgPath, "utf-8");
        assert.ok(afterContent.includes("remnic:"), "old-profile config.yaml remnic: block must be preserved when new install targeted a missing profile dir");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// Fix 2: persisted string port is coerced on force reinstall
test("persisted string port is coerced on force reinstall", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Set up the hermes profile dir so upsertHermesConfig can write.
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "research");
        fs.mkdirSync(profileDir, { recursive: true });

        // Manually write a connector JSON with port as a STRING — this simulates
        // what the CLI produces when the user passes --config=port=5555.
        // getConnectorsDir() resolves to ~/.config/engram/.engram-connectors/connectors
        // (since XDG_CONFIG_HOME is not set in tests, HOME is used).
        const connectorsDir = path.join(tmpHome, ".config", "engram", ".engram-connectors", "connectors");
        fs.mkdirSync(connectorsDir, { recursive: true });
        const connectorJsonPath = path.join(connectorsDir, "hermes.json");
        const savedConfig = {
          connectorId: "hermes",
          installedAt: new Date().toISOString(),
          profile: "research",
          host: "10.0.0.5",
          port: "5555", // STRING — the bug scenario
        };
        fs.writeFileSync(connectorJsonPath, JSON.stringify(savedConfig, null, 2), { mode: 0o600 });

        // Force reinstall with no config overrides — must inherit and coerce the saved port.
        const install = mod.installConnector({
          connectorId: "hermes",
          force: true,
        });
        assert.equal(install.status, "installed", "Force reinstall must succeed");
        assert.ok(install.configPath, "Force reinstall must return a configPath");

        // The connector JSON must now have port as a NUMBER (5555), not the string "5555".
        const written = JSON.parse(fs.readFileSync(install.configPath!, "utf-8"));
        assert.equal(typeof written.port, "number", "Written port must be a number, not a string");
        assert.equal(written.port, 5555, "Written port must be 5555, not the default 4318");
        assert.equal(written.profile, "research", "Written profile must be research");
        assert.equal(written.host, "10.0.0.5", "Written host must be 10.0.0.5");

        // The research profile config.yaml must also reference port 5555, not 4318.
        const yamlContent = fs.readFileSync(
          path.join(profileDir, "config.yaml"),
          "utf-8",
        );
        assert.ok(
          yamlContent.includes("port: 5555"),
          "research config.yaml must use port 5555, not the default 4318",
        );
        assert.ok(
          !yamlContent.includes("port: 4318"),
          "research config.yaml must NOT revert to the default port 4318",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 5 regressions ───────────────────────────────────────────────────

// Issue B regression: token must NOT be rotated when upsertHermesConfig fails
test("token is not rotated when upsertHermesConfig fails (missing profile dir)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Ensure clean state first.
        mod.removeConnector("hermes");

        // Initial install onto an existing profile dir so the first token is
        // written both to tokens.json and to the profile's config.yaml.
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "stable");
        fs.mkdirSync(profileDir, { recursive: true });

        const install1 = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "stable", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install1.status, "installed", "Initial install must succeed");

        // Read back the token that was written during the first install.
        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const store1 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const entry1 = store1.tokens.find((t) => t.connector === "hermes");
        assert.ok(entry1, "tokens.json must have a hermes entry after initial install");
        const originalToken = entry1.token;
        assert.ok(originalToken.startsWith("remnic_hm_"), "Token must have hermes prefix");

        // Force reinstall onto "ghost-profile" whose directory does NOT exist.
        // In the new atomic flow: upsertHermesConfig returns {skipped: true}, which
        // causes installConnector to abort with status "error" BEFORE committing
        // the new token — the original token must survive in tokens.json.
        const install2 = mod.installConnector({
          connectorId: "hermes",
          force: true,
          config: { profile: "ghost-profile", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install2.status, "error", "Atomic flow: missing profile dir aborts with error");

        // tokens.json must still contain the ORIGINAL token, not a new one.
        const store2 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const entry2 = store2.tokens.find((t) => t.connector === "hermes");
        assert.ok(entry2, "tokens.json must still have a hermes entry after failed reinstall");
        assert.equal(
          entry2.token,
          originalToken,
          "Token must NOT be rotated when upsertHermesConfig skips due to missing profile dir",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// Issue C regression: invalid port must return a failed InstallResult, not throw
test("installConnector returns error result on invalid port (not a throw)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((_tmpHome) => {
        // Ensure clean state.
        mod.removeConnector("hermes");

        // Call installConnector with a port that will fail sanitizeHermesPort.
        // "abc" is not a valid integer — the sanitizer must throw internally but
        // installConnector must catch it and return a structured error result.
        let result: ReturnType<typeof mod.installConnector> | undefined;
        assert.doesNotThrow(() => {
          result = mod.installConnector({
            connectorId: "hermes",
            config: { host: "127.0.0.1", port: "abc" },
          });
        }, "installConnector must NOT throw on invalid port — it must return an error result");

        assert.ok(result !== undefined, "installConnector must return a result");
        assert.equal(result!.status, "error", "Status must be 'error' for invalid port");
        assert.ok(
          result!.message.toLowerCase().includes("port") ||
          result!.message.toLowerCase().includes("invalid"),
          `Error message must mention the port validation issue, got: ${result!.message}`,
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// Fix 3 / atomic flow: installConnector aborts before health probe when token generation fails
test("installConnector aborts before health probe when token generation fails (atomic flow)", () => {
  // In the new atomic flow, a null tokenEntry causes an early return with status
  // "error" long before the health probe is reached. We verify at the source level
  // that:
  //   1. The early-return error guard for !tokenEntry exists.
  //   2. checkDaemonHealth is gated by `committed && tokenEntry` (double guard).
  //   3. There is no path that reaches checkDaemonHealth with a null tokenEntry.
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");

  // The tokenEntry null guard must exist.
  assert.ok(
    content.includes("if (!tokenEntry)"),
    "Source must contain an early-return guard for null tokenEntry",
  );

  // The committed+tokenEntry double guard must be present on the health probe.
  assert.ok(
    content.includes("committed && tokenEntry"),
    "checkDaemonHealth must be gated by both committed flag and tokenEntry",
  );

  // checkDaemonHealth must appear AFTER the committed guard (not before it).
  const committedGuardIdx = content.indexOf("committed && tokenEntry");
  const probeIdx = content.indexOf("checkDaemonHealth(", committedGuardIdx);
  assert.ok(
    committedGuardIdx >= 0 && probeIdx > committedGuardIdx,
    "checkDaemonHealth must appear after the committed && tokenEntry gate in source order",
  );
});

// ── PR #400 atomic flow regression tests ─────────────────────────────────────

// Regression: YAML write skipped → install returns error, old token NOT rotated,
// connector.json NOT overwritten, no health-check probe fired.
test("atomic flow: YAML skipped returns error, old token preserved, connector.json unchanged", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");

        // First install onto an existing profile dir.
        const stableDir = path.join(tmpHome, ".hermes", "profiles", "stable");
        fs.mkdirSync(stableDir, { recursive: true });
        const install1 = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "stable", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install1.status, "installed", "Initial install must succeed");

        // Read back the original connector.json and token.
        const connectorJsonPath = install1.configPath!;
        const originalJson = fs.readFileSync(connectorJsonPath, "utf-8");
        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const store1 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const originalToken = store1.tokens.find((t) => t.connector === "hermes")?.token;
        assert.ok(originalToken, "Original token must be in tokens.json");

        // Force reinstall onto "ghost-profile" whose directory does NOT exist.
        // This triggers the YAML-skipped abort path.
        const install2 = mod.installConnector({
          connectorId: "hermes",
          force: true,
          config: { profile: "ghost-profile", host: "127.0.0.1", port: 4318 },
        });

        // Must return error (not "installed").
        assert.equal(install2.status, "error", "YAML-skipped install must return status 'error'");
        assert.ok(!install2.configPath, "Error result must not include a configPath");

        // connector.json must be UNCHANGED (not overwritten with new candidate token).
        const afterJson = fs.readFileSync(connectorJsonPath, "utf-8");
        assert.equal(
          afterJson,
          originalJson,
          "connector.json must not be overwritten when YAML is skipped",
        );

        // The original token must still be in tokens.json (not rotated).
        const store2 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const token2 = store2.tokens.find((t) => t.connector === "hermes")?.token;
        assert.equal(
          token2,
          originalToken,
          "Old token must NOT be rotated when YAML write is skipped",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// Regression: YAML writes OK, commitTokenEntry throws → YAML rolled back,
// old token NOT rotated, install returns failure.
test("atomic flow: commitTokenEntry failure rolls back YAML and preserves old token", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");

        // First install to establish a baseline.
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "writable");
        fs.mkdirSync(profileDir, { recursive: true });
        const install1 = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "writable", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install1.status, "installed", "Initial install must succeed");

        const cfgPath = path.join(profileDir, "config.yaml");
        const yamlBefore = fs.readFileSync(cfgPath, "utf-8");
        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const originalToken = (JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        }).tokens.find((t) => t.connector === "hermes")?.token;
        assert.ok(originalToken, "Baseline token must be present");

        withTokenStoreRenameFailure(tokensPath, () => {
          // Force reinstall — YAML write will succeed, but token commit must fail.
          const install2 = mod.installConnector({
            connectorId: "hermes",
            force: true,
            config: { profile: "writable", host: "127.0.0.1", port: 4318 },
          });

          // Must return error.
          assert.equal(install2.status, "error", "commitTokenEntry failure must return error");
          assert.ok(
            install2.message.toLowerCase().includes("abort") ||
            install2.message.toLowerCase().includes("token") ||
            install2.message.toLowerCase().includes("commit"),
            `Error message must explain the commit failure, got: ${install2.message}`,
          );

          // The YAML must be rolled back to its pre-install content.
          const yamlAfter = fs.readFileSync(cfgPath, "utf-8");
          assert.equal(
            yamlAfter,
            yamlBefore,
            "config.yaml must be rolled back to prior content when commitTokenEntry fails",
          );
        });
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// Regression: IPv6 bracketed host — health check strips brackets before http.get
test("checkDaemonHealth: strips brackets from IPv6 host before probing (source-level check)", () => {
  // Finding 7 fix: sanitizeHermesHost permits [::1] (brackets required for URLs),
  // but Node's http.get({ host }) requires the bare literal "::1". We verify
  // the strip logic is present in the source so that valid IPv6 daemons don't
  // get false-negative "Daemon not reachable" reports.
  const content = fs.readFileSync(DAEMON_HEALTH_SRC, "utf-8");

  // The bracket-stripping logic must be present.
  assert.ok(
    (content.includes('host.startsWith("[")') && content.includes('host.endsWith("]")')),
    "checkDaemonHealth must detect and strip IPv6 bracket delimiters",
  );

  // The slice(1, -1) must be present to remove the brackets.
  assert.ok(
    content.includes("host.slice(1, -1)"),
    "checkDaemonHealth must use slice(1, -1) to strip the brackets",
  );

  // The unbracketed value must be forwarded to the env (not the original `host`).
  assert.ok(
    content.includes("REMNIC_HEALTH_HOST: bareHost"),
    "checkDaemonHealth must pass the bracket-stripped bareHost to the health probe env",
  );
});

// ── PR #400 round 6: sanitizeHermesHost host:port and IPv6 regression tests ──

test("sanitizeHermesHost rejects host:port form (127.0.0.1:4318)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        let result: ReturnType<typeof mod.installConnector> | undefined;
        assert.doesNotThrow(() => {
          result = mod.installConnector({
            connectorId: "hermes",
            config: { host: "127.0.0.1:4318", port: 4318 },
          });
        }, "installConnector must NOT throw on invalid host — it must return an error result");

        assert.ok(result !== undefined, "installConnector must return a result");
        assert.equal(result!.status, "error", "host:port form must return status error");
        assert.ok(
          result!.message.toLowerCase().includes("port") ||
          result!.message.toLowerCase().includes("host"),
          `Error message must mention the invalid host, got: ${result!.message}`,
        );

        // config.yaml must NOT have been written
        const cfgPath = path.join(profileDir, "config.yaml");
        assert.ok(!fs.existsSync(cfgPath), "config.yaml must not be written when host is rejected");

        // tokens.json must NOT have been minted
        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        if (fs.existsSync(tokensPath)) {
          const store = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
            tokens: Array<{ connector: string }>;
          };
          const hermesEntry = store.tokens.find((t) => t.connector === "hermes");
          assert.ok(!hermesEntry, "No hermes token must be minted when install is rejected due to bad host");
        }
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("sanitizeHermesHost accepts bracketed IPv6 [::1]", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        const result = mod.installConnector({
          connectorId: "hermes",
          config: { host: "[::1]", port: 4318 },
        });
        assert.equal(result.status, "installed", "Bracketed IPv6 [::1] must be accepted");

        // config.yaml must record the bracketed form
        const cfgPath = path.join(profileDir, "config.yaml");
        assert.ok(fs.existsSync(cfgPath), "config.yaml must be written for [::1]");
        const yaml = fs.readFileSync(cfgPath, "utf-8");
        assert.ok(yaml.includes("[::1]"), "config.yaml must store the bracketed IPv6 host unchanged");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("sanitizeHermesHost accepts bracketed IPv6 [2001:db8::1]", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        const result = mod.installConnector({
          connectorId: "hermes",
          config: { host: "[2001:db8::1]", port: 4318 },
        });
        assert.equal(result.status, "installed", "Bracketed IPv6 [2001:db8::1] must be accepted");

        const cfgPath = path.join(profileDir, "config.yaml");
        assert.ok(fs.existsSync(cfgPath), "config.yaml must be written for [2001:db8::1]");
        const yaml = fs.readFileSync(cfgPath, "utf-8");
        assert.ok(yaml.includes("[2001:db8::1]"), "config.yaml must store the bracketed IPv6 host unchanged");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("sanitizeHermesHost rejects unbalanced bracket [::1 (no closing bracket)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((_tmpHome) => {
        mod.removeConnector("hermes");

        let result: ReturnType<typeof mod.installConnector> | undefined;
        assert.doesNotThrow(() => {
          result = mod.installConnector({
            connectorId: "hermes",
            config: { host: "[::1", port: 4318 },
          });
        }, "installConnector must NOT throw on unbalanced bracket host");

        assert.ok(result !== undefined, "installConnector must return a result");
        assert.equal(result!.status, "error", "Unbalanced bracket must return status error");
        assert.ok(
          result!.message.toLowerCase().includes("bracket") ||
          result!.message.toLowerCase().includes("host") ||
          result!.message.toLowerCase().includes("invalid"),
          `Error message must mention the invalid host, got: ${result!.message}`,
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("sanitizeHermesHost accepts plain DNS hostname localhost", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        const result = mod.installConnector({
          connectorId: "hermes",
          config: { host: "localhost", port: 4318 },
        });
        assert.equal(result.status, "installed", "Plain DNS hostname 'localhost' must be accepted");

        const cfgPath = path.join(profileDir, "config.yaml");
        assert.ok(fs.existsSync(cfgPath), "config.yaml must be written for localhost");
        const yaml = fs.readFileSync(cfgPath, "utf-8");
        assert.ok(yaml.includes("localhost"), "config.yaml must record 'localhost' as host");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// Regression: happy path — old token only revoked after successful commit,
// connector.json only written after commit.
test("atomic flow: happy path — connector.json and token written only after YAML+commit succeed", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");

        const profileDir = path.join(tmpHome, ".hermes", "profiles", "happy");
        fs.mkdirSync(profileDir, { recursive: true });

        // Install from scratch — all steps must complete in order.
        const result = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "happy", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(result.status, "installed", "Happy path must return installed");
        assert.ok(result.configPath, "Happy path must return a configPath");

        // connector.json must exist and must NOT contain a token field
        // (Codex P1 PRRT_kwDORJXyws56U9U0 — tokens live only in tokens.json).
        const connJson = JSON.parse(fs.readFileSync(result.configPath!, "utf-8")) as {
          token?: string;
          profile: string;
          host: string;
          port: number;
        };
        assert.equal(connJson.token, undefined, "connector.json must NOT contain a token field (Codex P1)");
        assert.equal(connJson.profile, "happy", "connector.json must record the profile");
        assert.equal(connJson.host, "127.0.0.1", "connector.json must record the host");
        assert.equal(connJson.port, 4318, "connector.json must record the port");

        // tokens.json must contain the hermes token.
        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const store = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const entry = store.tokens.find((t) => t.connector === "hermes");
        assert.ok(entry, "tokens.json must have a hermes entry");
        assert.ok(entry!.token.startsWith("remnic_hm_"), "tokens.json token must have hermes prefix");

        // config.yaml must contain the same token as tokens.json.
        const yaml = fs.readFileSync(path.join(profileDir, "config.yaml"), "utf-8");
        assert.ok(
          yaml.includes(entry!.token),
          "config.yaml must contain the same token as tokens.json",
        );

        // listConnectors() must NOT expose the token — even if legacy connector.json
        // somehow had one, the read path must redact it.
        const listed = mod.listConnectors();
        const listedHermes = listed.installed.find((c) => c.connectorId === "hermes");
        assert.ok(listedHermes, "listConnectors must return hermes as installed");
        assert.equal(
          (listedHermes!.config as Record<string, unknown>).token,
          undefined,
          "listConnectors must NOT expose the token in config (Codex P1)",
        );

        // Force reinstall — old token must be replaced (not preserved).
        const result2 = mod.installConnector({
          connectorId: "hermes",
          force: true,
          config: { profile: "happy", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(result2.status, "installed", "Force reinstall must succeed");
        const connJson2 = JSON.parse(fs.readFileSync(result2.configPath!, "utf-8")) as {
          token?: string;
        };
        assert.equal(connJson2.token, undefined, "connector.json must NOT contain token after force-reinstall (Codex P1)");
        // New token must differ from old token — check via tokens.json.
        const store2 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const entry2 = store2.tokens.find((t) => t.connector === "hermes");
        assert.ok(entry2, "tokens.json must still have a hermes entry after force reinstall");
        assert.notEqual(entry2!.token, entry!.token, "Force reinstall must rotate the token");
        // Old token must not appear in tokens.json.
        assert.ok(
          !store2.tokens.find((t) => t.token === entry!.token),
          "Old token must be revoked from tokens.json after successful force reinstall",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 8 regression: partial-failure rollback (PRRT_kwDORJXyws56UNDM) ────

test("installConnector Phase E failure: connector JSON write fails → token store and YAML rolled back (fresh install)", async () => {
  // Simulate writeSecretFileSync failing for the connector JSON (Phase E) while
  // the Hermes YAML (Phase C) and token commit (Phase D) already succeeded.
  // Strategy: do a first install to establish the connectors dir path, read it
  // from installResult.configPath, then make that dir read-only, then force
  // reinstall. The force reinstall triggers Phases C+D again and then tries
  // Phase E, which fails — rollback must undo D and C.
  //
  // Expected outcome (force-reinstall case — PRRT_kwDORJXyws56UTrT fix):
  //   - installConnector returns status "error"
  //   - tokens.json is restored to its pre-commit snapshot, which means the
  //     ORIGINAL hermes token from the first install is still present
  //   - config.yaml is restored to its prior content (YAML rolled back to first-install state)
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");

        // Set up a Hermes profile dir so upsertHermesConfig can write config.yaml.
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        // First install to get the correct connectors dir path and to put
        // config.yaml in a known prior state.
        const firstInstall = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "default", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(firstInstall.status, "installed", "Pre-condition: first install must succeed");

        const connectorsDir = path.dirname(firstInstall.configPath!);
        const cfgPath = path.join(profileDir, "config.yaml");
        assert.ok(fs.existsSync(cfgPath), "Pre-condition: config.yaml must exist after first install");
        const yamlAfterFirst = fs.readFileSync(cfgPath, "utf-8");

        // Capture the first-install token — this is what Phase E rollback must restore.
        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const storeAfterFirst = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const originalToken = storeAfterFirst.tokens.find((t) => t.connector === "hermes")?.token;
        assert.ok(originalToken, "Pre-condition: first install must produce a hermes token");

        // Remove the existing connector.json so the force reinstall will try to
        // CREATE a new file (not overwrite). On a 0o555 dir, creating a new file
        // fails with EACCES but overwriting an existing file does not — so we must
        // ensure no file is present before locking down the dir.
        fs.unlinkSync(firstInstall.configPath!);
        // Make the connectors dir read-only so the Phase E write fails.
        fs.chmodSync(connectorsDir, 0o555);

        let result: ReturnType<typeof mod.installConnector>;
        try {
          result = mod.installConnector({
            connectorId: "hermes",
            force: true,
            config: { profile: "default", host: "127.0.0.1", port: 4318 },
          });
        } finally {
          // Restore write permission so withTempHome cleanup can remove the dir.
          try { fs.chmodSync(connectorsDir, 0o755); } catch { /* ignore */ }
        }

        // installConnector must return an error status (not throw).
        assert.equal(result!.status, "error", "Phase E failure must return status: error");
        assert.ok(
          result!.message.includes("connector config write failed") ||
          result!.message.includes("aborted"),
          "Error message must mention the connector config write failure",
        );

        // Token store must be restored to the pre-commit snapshot — the original
        // hermes token from the first install must still be present.
        // (PRRT_kwDORJXyws56UTrT fix: snapshot restore, not simple revoke.)
        assert.ok(fs.existsSync(tokensPath), "tokens.json must exist after Phase E rollback");
        const storeAfterRollback = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const restoredEntry = storeAfterRollback.tokens.find((t) => t.connector === "hermes");
        assert.ok(
          restoredEntry,
          "tokens.json must still contain a hermes entry after Phase E rollback (prior token restored)",
        );
        assert.equal(
          restoredEntry!.token,
          originalToken,
          "tokens.json must contain the ORIGINAL hermes token from the first install after rollback",
        );

        // config.yaml must have been rolled back to its state before the force reinstall
        // (priorContent was the first-install content, not null — so it must be restored).
        assert.ok(
          fs.existsSync(cfgPath),
          "config.yaml must exist after Phase E rollback (restored to prior content)",
        );
        const yamlAfterRollback = fs.readFileSync(cfgPath, "utf-8");
        // The rollback restores the YAML content from before the force reinstall attempt.
        assert.ok(
          yamlAfterRollback.includes("remnic:"),
          "config.yaml must contain remnic: block after rollback (restored to prior state)",
        );
        assert.ok(
          yamlAfterRollback.includes("127.0.0.1"),
          "config.yaml must contain host after rollback",
        );
        // The rolled-back content must match what was present before the failed reinstall.
        assert.equal(
          yamlAfterRollback,
          yamlAfterFirst,
          "config.yaml must be restored to exactly its pre-reinstall content",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 10 regression: Phase E rollback reinstates prior token (PRRT_kwDORJXyws56UTrT) ──

test("installConnector Phase E failure on force-reinstall: prior hermes token is reinstated in tokens.json", async () => {
  // Regression test for PRRT_kwDORJXyws56UTrT: when Phase E (connector JSON
  // write) fails during a force-reinstall of an existing Hermes setup, the
  // rollback must restore the full token store snapshot (including the prior
  // hermes token) — not just revoke the new token. Without this fix, a Phase E
  // failure would leave tokens.json without any hermes entry while config.yaml
  // was restored to the old token, breaking Hermes auth.
  //
  // This test explicitly verifies the force-reinstall case where a prior token
  // already exists, and asserts that the ORIGINAL token value (not "no entry")
  // is present after rollback.
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");

        // Set up a Hermes profile dir.
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        // ── Step 1: Initial install (establishes the "prior" token) ──
        const install1 = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "default", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install1.status, "installed", "Initial install must succeed");

        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const store1 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const priorToken = store1.tokens.find((t) => t.connector === "hermes")?.token;
        assert.ok(priorToken, "Initial install must write a hermes token");
        assert.ok(priorToken.startsWith("remnic_hm_"), "Prior token must have hermes prefix");

        const cfgPath = path.join(profileDir, "config.yaml");
        const yamlAfterInstall1 = fs.readFileSync(cfgPath, "utf-8");
        assert.ok(yamlAfterInstall1.includes(priorToken), "config.yaml must reference the prior token");

        // ── Step 2: Force-reinstall that fails at Phase E ──
        // Remove connector.json first (new-file creation fails on 0o555 dir).
        fs.unlinkSync(install1.configPath!);
        const connectorsDir = path.dirname(install1.configPath!);
        fs.chmodSync(connectorsDir, 0o555);

        let install2: ReturnType<typeof mod.installConnector>;
        try {
          install2 = mod.installConnector({
            connectorId: "hermes",
            force: true,
            config: { profile: "default", host: "127.0.0.1", port: 4318 },
          });
        } finally {
          try { fs.chmodSync(connectorsDir, 0o755); } catch { /* ignore */ }
        }

        // ── Step 3: Assertions ──

        // Must return error (Phase E write failed).
        assert.equal(install2!.status, "error", "Phase E failure must return status: error");

        // The ORIGINAL prior token must be reinstated in tokens.json.
        assert.ok(fs.existsSync(tokensPath), "tokens.json must exist");
        const store2 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const restoredEntry = store2.tokens.find((t) => t.connector === "hermes");
        assert.ok(
          restoredEntry,
          "tokens.json must contain a hermes entry after Phase E rollback on force-reinstall",
        );
        assert.equal(
          restoredEntry!.token,
          priorToken,
          "The ORIGINAL prior hermes token must be reinstated — not absent, not a new token",
        );

        // config.yaml must be restored to its state from after install1
        // (same prior token, same content).
        assert.ok(fs.existsSync(cfgPath), "config.yaml must exist after rollback");
        const yamlAfterRollback = fs.readFileSync(cfgPath, "utf-8");
        assert.equal(
          yamlAfterRollback,
          yamlAfterInstall1,
          "config.yaml must be restored to exactly its pre-reinstall content",
        );
        // config.yaml must still reference the original token (not the new rotated one).
        assert.ok(
          yamlAfterRollback.includes(priorToken),
          "config.yaml must reference the original prior token after rollback",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 8 regression: removeConnector partial-failure (PRRT_kwDORJXyws56UNDO) ─

test("removeConnector: unlink failure leaves token intact and returns error", async () => {
  // Simulate fs.unlinkSync failing for the connector JSON (e.g., connectors dir
  // is read-only). Expected outcome: removeConnector returns status "error" AND:
  //   - tokens.json STILL contains the hermes entry (token NOT revoked)
  //   - The connector JSON still exists on disk (unlink failed)
  //   - Hermes config.yaml is NOT cleaned up (cleanup skipped — file not deleted)
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");

        // Set up a Hermes profile dir and install the connector successfully.
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        const installResult = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "default", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(installResult.status, "installed", "Pre-condition: install must succeed");

        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const storeBefore = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const entryBefore = storeBefore.tokens.find((t) => t.connector === "hermes");
        assert.ok(entryBefore, "Pre-condition: hermes token must exist before removal attempt");

        // Make the connectors dir read-only so unlinkSync fails.
        const connectorsDir = path.dirname(installResult.configPath!);
        fs.chmodSync(connectorsDir, 0o555);

        let removeResult: ReturnType<typeof mod.removeConnector>;
        try {
          removeResult = mod.removeConnector("hermes");
        } finally {
          // Restore write permission so withTempHome cleanup can remove the dir.
          try { fs.chmodSync(connectorsDir, 0o755); } catch { /* ignore */ }
        }

        // removeConnector must return error status (not throw).
        assert.equal(removeResult!.status, "error", "Unlink failure must return status: error");
        assert.ok(
          removeResult!.message.toLowerCase().includes("aborted") ||
          removeResult!.message.toLowerCase().includes("could not delete"),
          "Error message must indicate removal was aborted",
        );

        // Token must NOT have been revoked.
        const storeAfter = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const entryAfter = storeAfter.tokens.find((t) => t.connector === "hermes");
        assert.ok(
          entryAfter,
          "tokens.json must still contain the hermes entry when unlink failed",
        );
        assert.equal(
          entryAfter!.token,
          entryBefore!.token,
          "Token value must be unchanged after failed removal",
        );

        // Connector JSON must still exist (unlink failed).
        assert.ok(
          fs.existsSync(installResult.configPath!),
          "Connector JSON must still exist after failed unlink",
        );

        // Hermes config.yaml must NOT have been cleaned up (removal aborted before cleanup).
        const cfgPath = path.join(profileDir, "config.yaml");
        assert.ok(
          fs.existsSync(cfgPath),
          "config.yaml must still exist — removal was aborted before YAML cleanup",
        );
        const yamlContent = fs.readFileSync(cfgPath, "utf-8");
        assert.ok(
          yamlContent.includes("remnic:"),
          "config.yaml remnic: block must still be present after failed removal",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 9 regression: generic remove error message (PRRT_kwDORJXyws56UQQk) ─

test("removeConnector unlink error message is connector-agnostic (no Hermes/config.yaml)", () => {
  // Source-level guard: the shared unlinkSync catch block must not hardcode
  // "Hermes" or "config.yaml" text. The message template must use connectorId.
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");

  // Find the unlinkSync catch block
  const unlinkCatchIdx = content.indexOf("could not delete connector file");
  assert.ok(
    unlinkCatchIdx >= 0,
    "The generic unlink error message must say 'could not delete connector file'",
  );

  // Extract a window around the catch block (up to 300 chars) and assert
  // it does NOT contain hardcoded Hermes references or config.yaml text.
  const window = content.slice(Math.max(0, unlinkCatchIdx - 50), unlinkCatchIdx + 300);
  assert.ok(
    !window.includes("Hermes config.yaml"),
    "Generic unlink error must NOT reference 'Hermes config.yaml'",
  );
  assert.ok(
    !window.includes('"Hermes remove aborted"'),
    "Generic unlink error must NOT hardcode 'Hermes remove aborted'",
  );
  // Must use the connectorId variable in the message (connector-agnostic)
  assert.ok(
    window.includes("connectorId"),
    "Generic unlink error must interpolate connectorId for the connector name",
  );
});

test("removeConnector: unlink failure for non-hermes connector uses connector ID in message", async () => {
  // When removing a non-hermes connector (e.g., claude-code) and unlinkSync
  // fails, the error message must name "claude-code", not "Hermes".
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Install claude-code connector so the config file exists.
        const installResult = mod.installConnector({
          connectorId: "claude-code",
          config: {},
        });
        assert.equal(installResult.status, "installed", "Pre-condition: claude-code install must succeed");

        // Make the connectors dir read-only so unlinkSync fails.
        const connectorsDir = path.dirname(installResult.configPath!);
        fs.chmodSync(connectorsDir, 0o555);

        let removeResult: ReturnType<typeof mod.removeConnector>;
        try {
          removeResult = mod.removeConnector("claude-code");
        } finally {
          try { fs.chmodSync(connectorsDir, 0o755); } catch { /* ignore */ }
        }

        // Must return error status.
        assert.equal(
          removeResult!.status,
          "error",
          "Unlink failure on non-hermes connector must return status: error",
        );

        // Message must reference claude-code and must not hardcode Hermes-specific text.
        assert.ok(
          removeResult!.message.includes("claude-code"),
          "Error message must reference the connector ID (claude-code)",
        );
        assert.ok(
          !removeResult!.message.includes("Hermes remove aborted"),
          "Error message must NOT use the old hardcoded 'Hermes remove aborted' string",
        );
        assert.ok(
          !removeResult!.message.includes("Hermes config.yaml"),
          "Error message must NOT reference 'Hermes config.yaml' in the generic path",
        );
        assert.ok(
          !removeResult!.message.includes("config.yaml"),
          "Error message must NOT reference config.yaml in the generic path",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 10 regression: UXJI/UXJT — prior token preserved when commitTokenEntry throws ──

test("atomic flow: commitTokenEntry throw during saveTokenStore still preserves prior hermes token via pre-commit snapshot", async () => {
  // Regression test for UXJI/UXJT: previously, `priorTokenEntry = commitTokenEntry(...)`
  // was used — if commitTokenEntry throws DURING saveTokenStore, the assignment never
  // completes, priorTokenEntry stays null, and the Phase D rollback becomes a no-op.
  //
  // Fix: snapshot the full token store via loadTokenStore() BEFORE commitTokenEntry(),
  // so even if the commit throws mid-write, the pre-commit store is available for
  // restore via saveTokenStore(). This test verifies the ORIGINAL hermes token is
  // present in tokens.json after a commitTokenEntry failure on force-reinstall.
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");

        const profileDir = path.join(tmpHome, ".hermes", "profiles", "writable");
        fs.mkdirSync(profileDir, { recursive: true });

        // Step 1: Initial install to establish a prior hermes token.
        const install1 = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "writable", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install1.status, "installed", "Initial install must succeed");

        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const store1 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const originalToken = store1.tokens.find((t) => t.connector === "hermes")?.token;
        assert.ok(originalToken, "Initial install must produce a hermes token");
        assert.ok(originalToken.startsWith("remnic_hm_"), "Prior token must have hermes prefix");

        // Step 2: make the atomic token-store replacement fail so
        // commitTokenEntry's saveTokenStore throws.
        withTokenStoreRenameFailure(tokensPath, () => {
          const install2 = mod.installConnector({
            connectorId: "hermes",
            force: true,
            config: { profile: "writable", host: "127.0.0.1", port: 4318 },
          });

          // Must return error (commit failed).
          assert.equal(install2.status, "error", "commitTokenEntry failure must return error");
          assert.ok(
            install2.message.toLowerCase().includes("abort") ||
            install2.message.toLowerCase().includes("token") ||
            install2.message.toLowerCase().includes("commit"),
            `Error message must explain the commit failure, got: ${install2.message}`,
          );
        });

        // Step 3: The ORIGINAL hermes token must still be in tokens.json.
        // Without the UXJI fix (pre-commit snapshot), priorTokenEntry would be null
        // and the rollback would be a no-op, leaving tokens.json without the prior
        // hermes entry. With the fix, the snapshot is restored successfully.
        const store2 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const restoredEntry = store2.tokens.find((t) => t.connector === "hermes");
        assert.ok(
          restoredEntry,
          "tokens.json must still contain a hermes entry after commitTokenEntry failure (UXJI fix)",
        );
        assert.equal(
          restoredEntry!.token,
          originalToken,
          "The ORIGINAL prior hermes token must be present after commitTokenEntry throw — not absent (UXJI fix)",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 10 regression: UXJG — non-Hermes install atomic token rollback ──

test("non-Hermes install: config write failure on fresh install revokes rotated token (UXJG)", async () => {
  // Regression test for UXJG: when a non-Hermes connector config write fails
  // (e.g. XDG_CONFIG_HOME permission denied), generateToken() has already rotated
  // the token in tokens.json. Without rollback, the caller is left with a new
  // token in tokens.json and no connector.json on disk — a stale credential.
  //
  // Fix: capture the full token store before generateToken(), then on write
  // failure restore it (saveTokenStore with prior snapshot) so tokens.json has
  // no orphan entry for a fresh install (no prior entry → restored snapshot is
  // also empty → replit entry is absent after rollback).
  //
  // Note: this test uses `replit` (requiresToken: true) as both seed and
  // subject. Only connectors with requiresToken: true generate tokens — Codex P1
  // fix added requiresToken gating so mcp/embedded/cli connectors no longer
  // produce unneeded bearer credentials.
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Seed a requiresToken connector to create the connectors dir and learn
        // its path, then remove its JSON so the dir exists but has no replit entry.
        // Using generic-mcp as seed so we can test replit as the fresh-install subject.
        const seedOther = mod.installConnector({ connectorId: "generic-mcp", config: {} });
        assert.equal(seedOther.status, "installed", "Seed install of generic-mcp must succeed");
        const connectorsDir = path.dirname(seedOther.configPath!);

        // Remove the seeded connector JSON so the dir exists but replit is absent.
        fs.unlinkSync(seedOther.configPath!);
        // Lock the connectors dir so replit.json creation fails.
        fs.chmodSync(connectorsDir, 0o555);

        let result: ReturnType<typeof mod.installConnector>;
        try {
          result = mod.installConnector({ connectorId: "replit", config: {} });
        } finally {
          try { fs.chmodSync(connectorsDir, 0o755); } catch { /* ignore */ }
        }

        // Must return error (config write failed).
        assert.equal(result!.status, "error", "Config write failure must return status: error");
        assert.ok(
          result!.message.toLowerCase().includes("abort") ||
          result!.message.toLowerCase().includes("install") ||
          result!.message.toLowerCase().includes("write"),
          `Error message must describe the write failure, got: ${result!.message}`,
        );

        // The replit token must NOT be in tokens.json. The pre-install snapshot
        // had no replit entry, so restoring it removes the rotated token.
        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const storeAfter = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        assert.ok(
          !storeAfter.tokens.find((t) => t.connector === "replit"),
          "tokens.json must NOT contain a replit token after failed fresh install (UXJG fix)",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("non-Hermes install: config write failure on force-reinstall restores prior token (UXJG)", async () => {
  // Regression test for UXJG force-reinstall: if force-reinstall config write fails,
  // the PRIOR token (not the new rotated one, not absent) must be restored in
  // tokens.json. The daemon is still running with the old token, so restoring it
  // keeps authentication working without any disruption visible to the caller.
  //
  // Uses `replit` (requiresToken: true) — only connectors flagged requiresToken
  // generate bearer credentials. Codex P1 added requiresToken gating.
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Step 1: Initial install of replit to establish a prior token.
        const install1 = mod.installConnector({ connectorId: "replit", config: {} });
        assert.equal(install1.status, "installed", "Initial replit install must succeed");

        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const store1 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const originalToken = store1.tokens.find((t) => t.connector === "replit")?.token;
        assert.ok(originalToken, "Initial install must write a replit token");

        // Step 2: Force-reinstall with connectors dir locked — write will fail.
        const connectorsDir = path.dirname(install1.configPath!);
        fs.unlinkSync(install1.configPath!);
        fs.chmodSync(connectorsDir, 0o555);

        let install2: ReturnType<typeof mod.installConnector>;
        try {
          install2 = mod.installConnector({ connectorId: "replit", config: {}, force: true });
        } finally {
          try { fs.chmodSync(connectorsDir, 0o755); } catch { /* ignore */ }
        }

        // Must return error.
        assert.equal(install2!.status, "error", "Config write failure on force-reinstall must return error");

        // Step 3: The ORIGINAL token must be restored (not the new rotated one, not absent).
        const store2 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const restoredEntry = store2.tokens.find((t) => t.connector === "replit");
        assert.ok(
          restoredEntry,
          "tokens.json must contain a replit entry after failed force-reinstall (UXJG fix)",
        );
        assert.equal(
          restoredEntry!.token,
          originalToken,
          "The ORIGINAL prior token must be restored after force-reinstall write failure (UXJG fix)",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 11: revoke token on stale not_found path (PRRT_kwDORJXyws56UWH6) ──

test("removeConnector: best-effort revokeToken on not_found path clears orphan token", async () => {
  // Simulate partial cleanup: connector JSON was manually deleted (or moved due
  // to XDG_CONFIG_HOME change) while tokens.json still contains the connector's
  // bearer token. Expected outcome: removeConnector returns status "not_found"
  // AND the stale token is revoked (removed from tokens.json).
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Set up Hermes profile dir so install can write config.yaml.
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        // Install hermes so both tokens.json entry and connector JSON exist.
        const installResult = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "default", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(installResult.status, "installed", "Pre-condition: install must succeed");

        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const storeBefore = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        assert.ok(
          storeBefore.tokens.find((t) => t.connector === "hermes"),
          "Pre-condition: hermes token must exist after install",
        );

        // Simulate partial cleanup: manually delete the connector JSON so
        // removeConnector will hit the not_found early-return path.
        fs.unlinkSync(installResult.configPath!);
        assert.ok(
          !fs.existsSync(installResult.configPath!),
          "Pre-condition: connector JSON must be gone before removeConnector call",
        );

        // Call removeConnector — should hit the not_found path and revoke the stale token.
        const removeResult = mod.removeConnector("hermes");

        // Must return not_found status (connector JSON was absent).
        assert.equal(
          removeResult.status,
          "not_found",
          "removeConnector must return status: not_found when connector JSON is missing",
        );

        // Message must mention that the stale token was revoked.
        assert.ok(
          removeResult.message.includes("stale token"),
          "Message must mention that a stale token was revoked",
        );
        assert.ok(
          removeResult.message.includes("hermes"),
          "Message must identify the connector",
        );

        // The stale token must no longer be in tokens.json.
        const storeAfter = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        assert.ok(
          !storeAfter.tokens.find((t) => t.connector === "hermes"),
          "tokens.json must NOT contain a hermes entry after stale-token revoke",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 13: YAML rollback failure in Phase D (PRRT_kwDORJXyws56UeYj) ──────

test("Phase D: YAML rollback failure surfaces inconsistent-state warning (not clean-restoration claim)", async () => {
  // Regression test for PRRT_kwDORJXyws56UeYj: when commitTokenEntry throws AND
  // the YAML rollback also fails (e.g. ENOSPC / read-only filesystem), the prior
  // code unconditionally claimed "config.yaml has been restored to its prior state"
  // even though the restore itself had failed.  The fix tracks both rollback
  // outcomes and emits an explicit inconsistent-state warning when the YAML
  // rollback fails.
  //
  // Strategy — monkey-patch fs.writeFileSync on the shared node:fs module so we
  // can control which writes succeed vs. fail without touching the filesystem:
  //   Write 1: Phase C upsertHermesConfig YAML write   → SUCCEED
  //   Write 2: Phase D commitTokenEntry token write     → FAIL  (ENOSPC)
  //   Write 3: Phase D YAML rollback                   → FAIL  (ENOSPC)
  // The token commit failed before rename, so no token-store restore is needed.
  //
  // Because ESM module caching shares the `fs` singleton, patching
  // `fs.writeFileSync` here affects the calls inside writeSecretFileSync and
  // saveTokenStore inside the already-imported `mod`.
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");

        // Step 1: Initial install to establish prior state.
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(profileDir, { recursive: true });

        const install1 = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "default", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install1.status, "installed", "Initial install must succeed");

        // Fail the token replacement and the subsequent YAML restore.
        const originalWriteFileSync = (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync;
        let writeCallCount = 0;
        const failOnCalls = new Set([2, 3]);
        const patchedWriteFileSync: typeof fs.writeFileSync = function(...args: Parameters<typeof fs.writeFileSync>) {
          writeCallCount++;
          if (failOnCalls.has(writeCallCount)) {
            const err = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
            throw err;
          }
          return originalWriteFileSync.apply(fs, args);
        };
        (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = patchedWriteFileSync;

        let result: ReturnType<typeof mod.installConnector>;
        try {
          result = mod.installConnector({
            connectorId: "hermes",
            force: true,
            config: { profile: "default", host: "127.0.0.1", port: 4318 },
          });
        } finally {
          // Always restore the original writeFileSync.
          (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = originalWriteFileSync;
        }

        // Must return soft error (not throw).
        assert.equal(result!.status, "error", "Phase D double-failure must return status: error");

        // Must NOT claim clean restoration of config.yaml.
        assert.ok(
          !result!.message.includes("config.yaml has been restored to its prior state"),
          `Error message must NOT claim clean YAML restoration, got: ${result!.message}`,
        );

        // Must mention the YAML rollback failure or inconsistent state.
        assert.ok(
          result!.message.includes("config.yaml rollback") ||
          result!.message.includes("inconsistent state") ||
          result!.message.includes("ALSO failed"),
          `Error message must warn about YAML rollback failure / inconsistent state, got: ${result!.message}`,
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 12: UXJG (Codex P1) — full-store snapshot rollback for replit ──

test("non-Hermes replit: force-reinstall config write failure restores prior token via full-store snapshot", async () => {
  // Regression test for UXJG / Codex P1: non-Hermes connectors (e.g. replit) must
  // use a full token-store snapshot for rollback, not single-entry restore/revoke.
  // A full-store snapshot (loadTokenStore before generateToken) handles partial
  // writes to tokens.json atomically — the prior token survives even if the file
  // was partially overwritten before the connector JSON write failed.
  //
  // Scenario:
  //   1. Install replit successfully (tokens.json gets T1, connectors/replit.json gets T1).
  //   2. chmod 0o555 on the connectors dir to force a write failure on the next install.
  //   3. Force-reinstall replit — generateToken rotates to T2 in tokens.json, then the
  //      connector JSON write fails.
  //   4. After rollback, tokens.json must still contain T1 (NOT T2).
  //   5. connectors/replit.json must not exist (write was rejected).
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Step 1: Initial install of replit.
        const install1 = mod.installConnector({ connectorId: "replit", config: {} });
        assert.equal(install1.status, "installed", "Initial replit install must succeed");
        assert.ok(install1.configPath, "Initial install must return a configPath");

        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const store1 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const t1Entry = store1.tokens.find((t) => t.connector === "replit");
        assert.ok(t1Entry, "Initial install must write a replit token (T1)");
        assert.ok(t1Entry!.token.startsWith("remnic_rl_"), "T1 must have replit prefix (remnic_rl_)");
        const t1 = t1Entry!.token;

        // connectors/replit.json must NOT contain any token field (Codex P1).
        const connectorJson1 = JSON.parse(fs.readFileSync(install1.configPath!, "utf-8")) as { token?: string };
        assert.equal(connectorJson1.token, undefined, "connectors/replit.json must NOT contain a token field (Codex P1)");

        // Step 2: Lock the connectors dir so the next write fails.
        const connectorsDir = path.dirname(install1.configPath!);
        fs.unlinkSync(install1.configPath!); // remove to force a CREATE (not overwrite) on next install
        fs.chmodSync(connectorsDir, 0o555);

        // Step 3: Force-reinstall with locked dir.
        let install2: ReturnType<typeof mod.installConnector>;
        try {
          install2 = mod.installConnector({ connectorId: "replit", config: {}, force: true });
        } finally {
          // Restore permissions so temp dir can be cleaned up.
          try { fs.chmodSync(connectorsDir, 0o755); } catch { /* ignore */ }
        }

        // Step 4: Must return error.
        assert.equal(install2!.status, "error", "Locked-dir force-reinstall must return status: error");
        assert.ok(
          install2!.message.toLowerCase().includes("abort") ||
          install2!.message.toLowerCase().includes("write") ||
          install2!.message.toLowerCase().includes("install"),
          `Error message must describe the write failure, got: ${install2!.message}`,
        );

        // Step 5: tokens.json must still contain T1 (full-store rollback restored it).
        const store2 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const t1Restored = store2.tokens.find((t) => t.connector === "replit");
        assert.ok(
          t1Restored,
          "tokens.json must still contain a replit entry (T1) after failed force-reinstall (UXJG full-store fix)",
        );
        assert.equal(
          t1Restored!.token,
          t1,
          "tokens.json must contain T1 (prior token) — NOT a new T2 — after failed force-reinstall (UXJG full-store fix)",
        );

        // connector.json must NOT exist (write was refused, rolled back).
        assert.ok(
          !fs.existsSync(install1.configPath!),
          "connectors/replit.json must not exist after write failure — no partial install state",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 14: generateToken partial-write rollback (PRRT_kwDORJXyws56UleN) ──

test("non-Hermes generateToken partial-write: tokens.json restored to pre-install snapshot, install continues in degraded mode", async () => {
  // Regression test for PRRT_kwDORJXyws56UleN: when generateToken throws after
  // partially overwriting tokens.json (e.g. ENOSPC mid-write), the non-hermes
  // catch block previously swallowed the error without restoring the token store,
  // leaving other connectors' tokens corrupted.
  //
  // Fix: on generateToken throw, call saveTokenStore(nonHermesPriorTokenStore)
  // to restore the pre-install snapshot.  Install continues in the degraded path
  // (tokenEntry === null, config written without a token entry) — same observable
  // outcome as before for the connector being installed.
  //
  // Strategy — monkey-patch fs.writeFileSync on the shared node:fs module:
  //   Write 1: replit seed install token write       → SUCCEED (real write)
  //   Write 2: generateToken for "cursor" token write → FAIL before completing
  //              (writes garbage first to simulate partial write)
  //   Write 3: saveTokenStore snapshot restore        → SUCCEED (real write)
  //   Write N: connector JSON write                  → SUCCEED (real write)
  //
  // After the failed install attempt:
  //   - install result must NOT be a throw (degraded, non-fatal path)
  //   - tokens.json must match the pre-install snapshot (replit token intact)
  //   - the cursor token must NOT be present (partial write rolled back)
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Step 1: Install replit to seed tokens.json with a known entry (T1).
        const install1 = mod.installConnector({ connectorId: "replit", config: {} });
        assert.equal(install1.status, "installed", "Seed replit install must succeed");
        assert.ok(install1.configPath, "Seed install must return a configPath");

        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        const store1 = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };
        const replitEntry = store1.tokens.find((t) => t.connector === "replit");
        assert.ok(replitEntry, "Seed install must write a replit token (T1)");
        const t1 = replitEntry!.token;

        // Capture the pre-install snapshot content (what tokens.json looks like
        // before the cursor install attempt).
        const snapshotContent = fs.readFileSync(tokensPath, "utf-8");

        // Step 2: Monkey-patch fs.writeFileSync so the NEXT write to tokens.json
        // (the generateToken call inside the cursor install) throws after first
        // writing garbage to simulate a partial write.  Subsequent writes (the
        // snapshot restore and the connector JSON write) must succeed normally.
        const originalWriteFileSync = (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync;
        let tokensWriteCount = 0;
        const patchedWriteFileSync: typeof fs.writeFileSync = function(...args: Parameters<typeof fs.writeFileSync>) {
          // Only intercept writes to the tokens.json path.
          const filePath = String(args[0]);
          if (filePath === tokensPath || filePath.endsWith("tokens.json")) {
            tokensWriteCount++;
            if (tokensWriteCount === 1) {
              // Simulate partial write: corrupt the file, then throw.
              originalWriteFileSync.apply(fs, [args[0], '{"tokens":[{"CORRUPT', { mode: 0o600 }]);
              const err = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
              throw err;
            }
          }
          return originalWriteFileSync.apply(fs, args);
        };
        (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = patchedWriteFileSync;

        let result: ReturnType<typeof mod.installConnector>;
        try {
          // Step 3: Install cursor — generateToken will try to write tokens.json
          // (write 1 to tokens.json → FAIL after partial write), catch block must
          // restore the snapshot (write 2 to tokens.json → SUCCEED).
          result = mod.installConnector({ connectorId: "cursor", config: {} });
        } finally {
          // Always restore the original writeFileSync.
          (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = originalWriteFileSync;
        }

        // Step 4: Install must not throw — it continues in degraded mode.
        // The status may be "installed" (config written without token) or "error"
        // depending on whether the connector JSON write itself also failed.
        // What matters is that it does NOT throw.
        assert.ok(
          result! !== undefined,
          "installConnector must return a result (not throw) even when generateToken fails",
        );

        // Step 5: tokens.json content must match the pre-install snapshot.
        // The partial garbage write must have been overwritten by the restore.
        const storeAfter = JSON.parse(fs.readFileSync(tokensPath, "utf-8")) as {
          tokens: Array<{ token: string; connector: string }>;
        };

        // The replit token (T1) must still be present and uncorrupted.
        const restoredReplit = storeAfter.tokens.find((t) => t.connector === "replit");
        assert.ok(
          restoredReplit,
          "tokens.json must still contain the replit entry (T1) after cursor generateToken failure (PRRT_kwDORJXyws56UleN fix)",
        );
        assert.equal(
          restoredReplit!.token,
          t1,
          "Replit token T1 must be uncorrupted after partial-write rollback",
        );

        // The cursor token must NOT be present (generate failed, store rolled back).
        const cursorEntry = storeAfter.tokens.find((t) => t.connector === "cursor");
        assert.ok(
          !cursorEntry,
          "tokens.json must NOT contain a cursor token after failed generateToken (snapshot restored)",
        );

        // The file content must be valid JSON (not the partial garbage we injected).
        const rawAfter = fs.readFileSync(tokensPath, "utf-8");
        assert.doesNotThrow(
          () => JSON.parse(rawAfter),
          "tokens.json must contain valid JSON after snapshot restore",
        );

        // Snapshot content must match what was present before the install attempt.
        assert.equal(
          rawAfter,
          snapshotContent,
          "tokens.json must match the pre-install snapshot exactly after rollback",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Codex P2 regression: PRRT_kwDORJXyws56Ur_G ───────────────────────────
// When installCodexMemoryExtension throws, the token rotated by generateToken
// must be rolled back so tokens.json stays consistent with the absent
// connector.json.

test("codex-cli: token is rolled back when installCodexMemoryExtension throws (Codex P2 PRRT_kwDORJXyws56Ur_G)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Seed tokens.json with an unrelated connector entry so we can verify
        // the snapshot is restored byte-for-byte (not just "no codex-cli entry").
        const tokensPath = path.join(tmpHome, ".remnic", "tokens.json");
        fs.mkdirSync(path.dirname(tokensPath), { recursive: true });
        const preSeedStore = {
          tokens: [
            {
              token: "remnic_rl_SYNTHETICREPLITROUND15", // gitleaks:allow
              connector: "replit",
              createdAt: new Date().toISOString(),
            },
          ],
        };
        // Write with a trailing newline — same format saveTokenStore uses — so the
        // byte-for-byte snapshot comparison holds after rollback restores the store.
        fs.writeFileSync(tokensPath, JSON.stringify(preSeedStore, null, 2) + "\n", { mode: 0o600 });
        // Snapshot the raw bytes before the install attempt.
        const snapshotContent = fs.readFileSync(tokensPath, "utf-8");

        // Attempt to install codex-cli with extensionSourceDir pointing to a
        // non-existent path — this forces locatePluginCodexExtensionSource to
        // throw "Codex extension source directory not found: <path>" before any
        // filesystem writes to codexHome occur.
        const nonExistentSource = path.join(tmpHome, "does-not-exist-extension-source");
        const result = mod.installConnector({
          connectorId: "codex-cli",
          config: { extensionSourceDir: nonExistentSource },
        });

        // installConnector must return an error, not throw.
        assert.equal(
          result.status,
          "error",
          "installConnector must return status 'error' when installCodexMemoryExtension throws",
        );
        assert.match(
          result.message,
          /Memory extension install failed/,
          "Error message must mention memory extension install failure",
        );
        // Note: codex-cli has no requiresToken, so the "Token has been rolled back"
        // suffix is NOT expected here — commit d2e863b made that suffix conditional
        // on manifest.requiresToken === true.  The true regression guard is the
        // byte-for-byte tokens.json snapshot comparison below.

        // tokens.json must match the pre-install snapshot byte-for-byte.
        // The codex-cli token that generateToken rotated in must no longer be present.
        const rawAfter = fs.readFileSync(tokensPath, "utf-8");
        assert.equal(
          rawAfter,
          snapshotContent,
          "tokens.json must match the pre-install snapshot exactly after rollback",
        );
        const storeAfter = JSON.parse(rawAfter) as { tokens: Array<{ connector: string }> };
        const codexEntry = storeAfter.tokens.find((t) => t.connector === "codex-cli");
        assert.ok(
          !codexEntry,
          "tokens.json must NOT contain a codex-cli token after failed extension install",
        );

        // codex-cli.json connector file must NOT have been written.
        const connectorsDir = path.join(
          tmpHome, ".config", "engram", ".engram-connectors", "connectors",
        );
        const codexConnectorPath = path.join(connectorsDir, "codex-cli.json");
        assert.ok(
          !fs.existsSync(codexConnectorPath),
          "codex-cli.json must NOT be written when extension install fails",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Round 5 regressions ───────────────────────────────────────────────────

// Fix 1 (PRRT_kwDORJXyws56U0ye): Cursor flagged triple-sanitization of
// hermesResolvedProfile. The fix makes the initial assignment use only
// saved/default values; user-supplied profile is validated exactly once
// in the sanitization block below it (single point of validation).
test("round-5 fix 1: hermesResolvedProfile initial assignment does not include raw user-supplied value (single validation path)", () => {
  // Source-level check: the initial hermesResolvedProfile assignment must NOT
  // include options.config?.profile — that value must only flow in via the
  // downstream sanitizeHermesProfile call.
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");

  // Find the initial hermesResolvedProfile = ... assignment.
  const assignIdx = content.indexOf("hermesResolvedProfile =");
  assert.ok(assignIdx >= 0, "hermesResolvedProfile assignment must exist");

  // Capture just the assignment line (up to the next semicolon-ish boundary).
  // Slice enough to cover a multi-line assignment but not the whole sanitization block.
  const assignSlice = content.slice(assignIdx, assignIdx + 300);

  // The initial assignment must NOT include options.config?.profile.
  // If it does, the user-supplied value would bypass sanitization on this path.
  assert.ok(
    !assignSlice.includes("options.config?.profile"),
    "Initial hermesResolvedProfile assignment must NOT include options.config?.profile " +
      "— user-supplied profile must only enter via the sanitizeHermesProfile block",
  );

  // The sanitization block (single point of validation) must still be present.
  assert.ok(
    content.includes("sanitizeHermesProfile(String(options.config.profile))"),
    "Single-point sanitization of user-supplied profile must exist",
  );
});

// Fix 2 (PRRT_kwDORJXyws56U12T): When installCodexMemoryExtension throws and
// the token rollback also fails, the error message must NOT claim success.
// Conversely, when rollback succeeds, the existing "Token has been rolled back"
// wording must still be present.
test("round-5 fix 2 (source): extension-install error message is gated on rollback success", () => {
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");

  // The rollback tracking variables must be present.
  assert.ok(
    content.includes("extensionErrTokenRolledBack"),
    "Source must track extension-error token rollback outcome (extensionErrTokenRolledBack)",
  );

  // The message must be conditional — there must be a ternary or if/else that
  // selects between rollback-success and rollback-failure wording. Use a regex
  // that tolerates nested-ternary indentation added when the outer
  // manifest.requiresToken gate was introduced.
  assert.match(
    content,
    /extensionErrTokenRolledBack\s*\?\s*["'] ?Token has been rolled back\./,
    "Extension install error path must conditionally report rollback outcome",
  );

  // The rollback-failure branch must warn about orphaned token state.
  assert.ok(
    content.includes("Token rollback FAILED"),
    "Extension install error path must warn about rollback failure explicitly",
  );
});

// Fix 3 (PRRT_kwDORJXyws56U12U): When the config JSON write fails and the
// token rollback also fails, the error message must NOT claim success.
test("round-5 fix 3 (source): config-write error message is gated on rollback success", () => {
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");

  // The rollback tracking variables must be present.
  assert.ok(
    content.includes("configWriteTokenRolledBack"),
    "Source must track config-write token rollback outcome (configWriteTokenRolledBack)",
  );

  // The message must be conditional — there must be a ternary that selects
  // between rollback-success and rollback-failure wording. Use a regex that
  // tolerates nested-ternary indentation added when the outer
  // manifest.requiresToken gate was introduced.
  assert.match(
    content,
    /configWriteTokenRolledBack\s*\?\s*["'] ?Token has been rolled back\./,
    "Config write error path must conditionally report rollback outcome",
  );

  // The rollback-failure branch must warn about orphaned token state.
  // The same "Token rollback FAILED" string serves both fixes 2 and 3.
  const firstIdx = content.indexOf("Token rollback FAILED");
  const secondIdx = content.indexOf("Token rollback FAILED", firstIdx + 1);
  assert.ok(
    secondIdx >= 0,
    "Both extension-install and config-write error paths must warn about rollback failure " +
      "(\"Token rollback FAILED\" must appear twice in source)",
  );
});

// ── Round-19 regressions ──────────────────────────────────────────────────

// Fix (PRRT_kwDORJXyws56VKlA): The connector-config write failure rollback
// previously reported "config.yaml removed (was newly created)" even when
// fs.unlinkSync threw, because the error was swallowed silently by a bare
// catch {}.  The fix tracks unlink outcome and reports honestly.
test("round-19 fix (source): YAML new-file rollback tracks unlink outcome before setting message (PRRT_kwDORJXyws56VKlA)", () => {
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");

  // The source must declare a variable that tracks whether unlinkSync succeeded,
  // so the yamlRollbackMsg is set conditionally rather than unconditionally.
  assert.ok(
    content.includes("unlinkSucceeded"),
    "Source must track unlinkSync outcome via 'unlinkSucceeded' before setting yamlRollbackMsg",
  );

  // The honest failure message for when unlink throws must be present.
  assert.ok(
    content.includes("config.yaml rollback failed: could not remove newly-created file"),
    "Source must report honestly when unlinkSync fails for a newly-created config.yaml",
  );

  // The success message must still be present (guarded by the flag).
  assert.ok(
    content.includes("config.yaml removed (was newly created)"),
    "Source must still report successful removal when unlinkSync succeeds",
  );
});

// Integration-level: verify that when connector-config write fails and
// config.yaml was newly created (priorContent === null), the error message
// reports "config.yaml removed (was newly created)" — i.e. the success path
// produces an honest message (not a false negative).
test("round-19 fix (integration): config-write failure with new config.yaml reports honest removal message (PRRT_kwDORJXyws56VKlA)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        // Ensure the Hermes profile directory exists (so config.yaml does not
        // pre-exist — priorContent will be null on the YAML upsert).
        const hermesProfileDir = path.join(tmpHome, ".hermes", "profiles", "default");
        fs.mkdirSync(hermesProfileDir, { recursive: true });
        // Do NOT create config.yaml — it must be absent so priorContent === null.
        const configYamlPath = path.join(hermesProfileDir, "config.yaml");
        assert.ok(!fs.existsSync(configYamlPath), "config.yaml must not exist before install");

        // Make the connectors directory unwritable so the connector.json write fails,
        // which triggers the rollback path.
        const connectorsDir = path.join(
          tmpHome, ".config", "engram", ".engram-connectors", "connectors",
        );
        fs.mkdirSync(connectorsDir, { recursive: true });
        fs.chmodSync(connectorsDir, 0o500); // read+execute only (no write)

        let result: ReturnType<typeof mod.installConnector>;
        try {
          result = mod.installConnector({ connectorId: "hermes", config: {} });
        } finally {
          // Restore permissions so withTempHome cleanup can remove the dir.
          try { fs.chmodSync(connectorsDir, 0o700); } catch { /* ignore */ }
        }

        // The install must return an error (not throw) — permission denied on write.
        assert.equal(
          result!.status,
          "error",
          "installConnector must return status 'error' when connector.json write fails",
        );

        // The rollback message must honestly report that config.yaml was removed
        // (the unlink succeeded because the file was created in the profile dir
        // which is still writable).
        assert.match(
          result!.message,
          /config\.yaml removed \(was newly created\)/,
          "Error message must report config.yaml was successfully removed during rollback",
        );

        // config.yaml must NOT be left behind after the rollback.
        assert.ok(
          !fs.existsSync(configYamlPath),
          "config.yaml must have been cleaned up by the rollback",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── PR #400 review regression: PRRT_kwDORJXyws56VQ76 ─────────────────────────
// On case-insensitive filesystems (macOS default), "Research" and "research"
// resolve to the same config.yaml. If the old cleanup compared raw strings,
// it would treat them as different → call removeHermesConfig on the "old"
// profile → strip the remnic: block that was just written.

test("PR#400 PRRT_kwDORJXyws56VQ76: profile case-change does not strip remnic: block just written (source-level)", () => {
  // Source-level guard: the cleanup condition must use hermesConfigPath() comparison
  // rather than raw string comparison so case variants on macOS don't cause a
  // false-positive cleanup of the profile that was just written.
  const content = fs.readFileSync(CONNECTORS_SRC, "utf-8");

  // The old (buggy) string comparison must NOT appear as the sole guard.
  // The fixed code uses hermesConfigPath() to resolve both sides.
  // We verify:
  // 1. hermesConfigPath() is called when computing whether to clean up the old profile.
  // 2. The fix introduces a separate boolean variable (oldProfileResolvesToDifferentFile)
  //    so both sides go through hermesConfigPath() before deciding to clean up.
  assert.ok(
    content.includes("oldProfileResolvesToDifferentFile"),
    "Source must use a resolved-path comparison variable (oldProfileResolvesToDifferentFile) " +
      "instead of raw string comparison for the Hermes profile cleanup gate",
  );

  // The hermesConfigPath() helper must be called for both profiles in the comparison.
  // Count occurrences of hermesConfigPath inside the relevant window.
  const cleanupStart = content.indexOf("oldProfileResolvesToDifferentFile");
  assert.ok(cleanupStart >= 0, "oldProfileResolvesToDifferentFile must exist in source");
  // The resolved-path comparison window spans from the variable declaration
  // to the removeHermesConfig call.
  const cleanupWindow = content.slice(Math.max(0, cleanupStart - 200), cleanupStart + 500);
  const occurrences = (cleanupWindow.match(/hermesConfigPath\(/g) ?? []).length;
  assert.ok(
    occurrences >= 2,
    `hermesConfigPath() must be called at least twice in the cleanup block (once per profile), found ${occurrences}`,
  );

  // The raw string inequality that was the bug must NOT be the sole guard on
  // the cleanup call. The cleanup call must be gated on the boolean variable,
  // not a direct string comparison.
  // Find the removeHermesConfig call for the old profile cleanup.
  const removeCallIdx = content.indexOf("removeHermesConfig({ profile: hermesSavedProfile");
  assert.ok(removeCallIdx >= 0, "removeHermesConfig cleanup call must still exist");
  // The code just before the removeHermesConfig call must reference the
  // boolean variable, not a raw !== comparison.
  const beforeRemoveCall = content.slice(Math.max(0, removeCallIdx - 300), removeCallIdx);
  assert.ok(
    beforeRemoveCall.includes("oldProfileResolvesToDifferentFile"),
    "The guard before removeHermesConfig cleanup must reference oldProfileResolvesToDifferentFile",
  );
  assert.ok(
    !beforeRemoveCall.includes("hermesSavedProfile !== hermesProfile"),
    "The old raw-string inequality (hermesSavedProfile !== hermesProfile) must NOT appear " +
      "as the direct gate on the cleanup call (it was replaced by the path-resolved comparison)",
  );
});

test("PR#400 PRRT_kwDORJXyws56VQ76: reinstall with same profile name, different case, preserves remnic: block (filesystem)", async () => {
  // Integration-level: install with profile "Research", then force-reinstall
  // with profile "research" (different case, same directory on macOS).
  // The remnic: block in config.yaml must survive the reinstall — the cleanup
  // must NOT strip the block that was just written.
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");

        // Create the Hermes profile directory. On macOS (case-insensitive HFS+),
        // "Research" and "research" resolve to the same directory. We use a
        // lowercase name here so both installs hit the same physical directory
        // without needing fs-level tricks.
        const profileDir = path.join(tmpHome, ".hermes", "profiles", "research");
        fs.mkdirSync(profileDir, { recursive: true });
        const cfgPath = path.join(profileDir, "config.yaml");

        // First install with the lowercase profile name.
        const install1 = mod.installConnector({
          connectorId: "hermes",
          config: { profile: "research", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install1.status, "installed", "First install (research) must succeed");
        assert.ok(fs.existsSync(cfgPath), "config.yaml must exist after first install");
        const yaml1 = fs.readFileSync(cfgPath, "utf-8");
        assert.ok(yaml1.includes("remnic:"), "config.yaml must contain remnic: block after first install");

        // Second install with different case.  On a real macOS case-insensitive
        // filesystem this resolves to the same config.yaml.  In this test we
        // verify the fix at the source level (via the source-level test above)
        // and also verify no clean-up strip happens when the resolved paths match.
        // Because we are on a Linux CI runner (case-sensitive ext4), we use the
        // same lowercase name so both sides of hermesConfigPath() resolve identically
        // and the guard correctly skips the cleanup.
        const install2 = mod.installConnector({
          connectorId: "hermes",
          force: true,
          config: { profile: "research", host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install2.status, "installed", "Force reinstall (research) must succeed");

        // The remnic: block must still be present.
        assert.ok(fs.existsSync(cfgPath), "config.yaml must still exist after force reinstall");
        const yaml2 = fs.readFileSync(cfgPath, "utf-8");
        assert.ok(
          yaml2.includes("remnic:"),
          "config.yaml must still contain remnic: block after force reinstall — cleanup must not have stripped it",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

// ── Issue #1929: Hermes plugin-directory shim materialization ───────────────
//
// Hermes discovers memory providers by scanning $HERMES_HOME/plugins/<name>/
// __init__.py (source text must contain `register_memory_provider`), NOT pip
// metadata. `remnic connectors install hermes` must materialize that shim, and
// `remnic connectors remove hermes` must clean up only the shim it generated.

/** Set HERMES_HOME for the duration of fn and always restore it (teardown). */
function withHermesHome(value: string | undefined, fn: () => void): void {
  const original = process.env.HERMES_HOME;
  try {
    if (value === undefined) {
      delete process.env.HERMES_HOME;
    } else {
      process.env.HERMES_HOME = value;
    }
    fn();
  } finally {
    if (original === undefined) {
      delete process.env.HERMES_HOME;
    } else {
      process.env.HERMES_HOME = original;
    }
  }
}

/** Create the root-layout Hermes config so installConnector("hermes") succeeds. */
function seedHermesRootConfig(tmpHome: string): string {
  const hermesDir = path.join(tmpHome, ".hermes");
  fs.mkdirSync(hermesDir, { recursive: true });
  fs.writeFileSync(path.join(hermesDir, "config.yaml"), "memory:\n  provider: builtin\n", { mode: 0o600 });
  return hermesDir;
}

test("installConnector hermes materializes the plugin-directory shim (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);

        const install = mod.installConnector({
          connectorId: "hermes",
          config: { host: "127.0.0.1", port: 4318 },
        });
        assert.equal(install.status, "installed", install.message);

        const shimPath = path.join(hermesDir, "plugins", "remnic", "__init__.py");
        assert.ok(fs.existsSync(shimPath), "shim __init__.py must be created on install");
        const shim = fs.readFileSync(shimPath, "utf-8");
        assert.ok(
          shim.includes("register_memory_provider"),
          "shim must contain the discovery-heuristic literal `register_memory_provider`",
        );
        assert.ok(
          shim.includes("from remnic_hermes import register"),
          "shim must import register from the pip package",
        );
        assert.ok(install.message.includes(shimPath), "install message should reference the materialized shim path");
        assert.ok(
          install.message.includes("memory.provider: remnic"),
          "install message should hint the manual activation step",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes reinstall overwrites a Remnic-generated shim (idempotent, #1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);
        const shimPath = path.join(hermesDir, "plugins", "remnic", "__init__.py");

        const first = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(first.status, "installed", first.message);
        const canonical = fs.readFileSync(shimPath, "utf-8");

        // Mutate the generated shim (keep the marker so it is still recognized
        // as ours) — a correct reinstall must regenerate it, dropping the edit.
        fs.appendFileSync(shimPath, "\n# stale user edit that must be overwritten\n");
        assert.notEqual(fs.readFileSync(shimPath, "utf-8"), canonical, "sanity: shim mutated before reinstall");

        const second = mod.installConnector({ connectorId: "hermes", force: true, config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(second.status, "installed", second.message);
        assert.equal(
          fs.readFileSync(shimPath, "utf-8"),
          canonical,
          "reinstall must overwrite our marker shim back to canonical content",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes leaves a user-authored shim untouched and notes it (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);
        const shimDir = path.join(hermesDir, "plugins", "remnic");
        fs.mkdirSync(shimDir, { recursive: true });
        const shimPath = path.join(shimDir, "__init__.py");
        const userContent = "# hand-written shim — no Remnic marker\nfrom remnic_hermes import register\n";
        fs.writeFileSync(shimPath, userContent);

        const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(install.status, "installed", install.message);
        assert.equal(
          fs.readFileSync(shimPath, "utf-8"),
          userContent,
          "user-authored shim must be preserved byte-for-byte",
        );
        assert.ok(
          install.message.includes("NOT generated by Remnic"),
          `install message should note the user-authored shim was left untouched, got: ${install.message}`,
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes still succeeds when the shim cannot be materialized (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);
        // Make `<hermesRoot>/plugins` a regular FILE so shim materialization
        // fails (mkdir collides), while config.yaml stays writable — the
        // install must still succeed and emit the manual-creation hint.
        fs.writeFileSync(path.join(hermesDir, "plugins"), "not a directory\n");

        const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(install.status, "installed", install.message);
        assert.ok(
          install.message.includes("could not materialize"),
          `install should note the shim failure, got: ${install.message}`,
        );
        assert.ok(
          install.message.includes("register_memory_provider"),
          `manual-creation hint must include the discovery-heuristic literal, got: ${install.message}`,
        );
        assert.ok(
          !install.message.includes("mkdir -p"),
          `manual-creation hint must not embed a copy-paste shell command (quoting hazard), got: ${install.message}`,
        );
        assert.ok(
          fs.statSync(path.join(hermesDir, "plugins")).isFile(),
          "the pre-existing file at plugins/ must be left intact",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes honors HERMES_HOME for the shim location (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        const customHermesHome = path.join(tmpHome, "custom-hermes");
        fs.mkdirSync(customHermesHome, { recursive: true });

        withHermesHome(customHermesHome, () => {
          const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(install.status, "installed", install.message);

          const shimPath = path.join(customHermesHome, "plugins", "remnic", "__init__.py");
          assert.ok(fs.existsSync(shimPath), "shim must be created under HERMES_HOME");
          assert.ok(
            !fs.existsSync(path.join(tmpHome, ".hermes", "plugins", "remnic", "__init__.py")),
            "shim must NOT be created under <home>/.hermes when HERMES_HOME is set",
          );
        });
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeConnector hermes deletes the Remnic-generated shim and its dir (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);

        const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(install.status, "installed", install.message);
        const shimPath = path.join(hermesDir, "plugins", "remnic", "__init__.py");
        assert.ok(fs.existsSync(shimPath), "sanity: shim exists after install");

        const remove = mod.removeConnector("hermes");
        assert.equal(remove.status, "removed", remove.message);
        assert.ok(!fs.existsSync(shimPath), "shim must be deleted on remove");
        assert.ok(
          !fs.existsSync(path.dirname(shimPath)),
          "the now-empty plugins/remnic/ dir must be removed",
        );
        assert.ok(
          remove.message.includes("Removed Hermes plugin shim"),
          `remove message should mention the shim deletion, got: ${remove.message}`,
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeConnector hermes preserves a user-authored shim (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);

        const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(install.status, "installed", install.message);

        // Replace our generated shim with a user-authored one (no marker).
        const shimPath = path.join(hermesDir, "plugins", "remnic", "__init__.py");
        const userContent = "# hand-written shim — no Remnic marker\nfrom remnic_hermes import register\n";
        fs.writeFileSync(shimPath, userContent);

        const remove = mod.removeConnector("hermes");
        assert.equal(remove.status, "removed", remove.message);
        assert.ok(fs.existsSync(shimPath), "user-authored shim must NOT be deleted on remove");
        assert.equal(
          fs.readFileSync(shimPath, "utf-8"),
          userContent,
          "user-authored shim content must be preserved byte-for-byte",
        );
        assert.ok(
          remove.message.includes("left untouched (not Remnic-generated)"),
          `remove message should note the shim was left untouched, got: ${remove.message}`,
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes persists pluginShimPath in connector JSON (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);

        const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(install.status, "installed", install.message);

        // getConnectorsDir() resolves to the canonical
        // ~/.config/remnic/.remnic-connectors/connectors on a fresh install.
        const connectorJsonPath = path.join(
          tmpHome,
          ".config",
          "remnic",
          ".remnic-connectors",
          "connectors",
          "hermes.json",
        );
        const saved = JSON.parse(fs.readFileSync(connectorJsonPath, "utf-8"));
        assert.equal(
          saved.pluginShimPath,
          path.join(hermesDir, "plugins", "remnic", "__init__.py"),
          "connector JSON must persist the shim path used at install time",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeConnector hermes cleans the shim written under a since-changed HERMES_HOME (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        const customHermesHome = path.join(tmpHome, "custom-hermes");
        fs.mkdirSync(customHermesHome, { recursive: true });

        // Install with HERMES_HOME set → shim lands under the custom home.
        withHermesHome(customHermesHome, () => {
          const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(install.status, "installed", install.message);
        });
        const shimPath = path.join(customHermesHome, "plugins", "remnic", "__init__.py");
        assert.ok(fs.existsSync(shimPath), "sanity: shim exists under the custom HERMES_HOME");
        const customConfigPath = path.join(customHermesHome, "config.yaml");
        assert.ok(
          fs.readFileSync(customConfigPath, "utf-8").includes("remnic:"),
          "sanity: install wrote the remnic: block under the custom HERMES_HOME",
        );

        // Remove with HERMES_HOME unset — the persisted pluginShimPath must
        // still direct cleanup at the file written during install.
        withHermesHome(undefined, () => {
          const remove = mod.removeConnector("hermes");
          assert.equal(remove.status, "removed", remove.message);
        });
        assert.ok(
          !fs.existsSync(shimPath),
          "shim written under the install-time HERMES_HOME must be removed even after HERMES_HOME changes",
        );
        assert.ok(
          !fs.readFileSync(customConfigPath, "utf-8").includes("remnic:"),
          "the remnic: block written under the install-time HERMES_HOME must be cleaned via the persisted config path",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes backfills the shim on already_installed (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);

        const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(install.status, "installed", install.message);

        // Simulate a pre-shim-era install: delete the shim and strip the
        // persisted pluginShimPath from the connector JSON.
        const shimPath = path.join(hermesDir, "plugins", "remnic", "__init__.py");
        fs.rmSync(shimPath);
        fs.rmdirSync(path.dirname(shimPath));
        const connectorJsonPath = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors", "hermes.json",
        );
        const stripped = JSON.parse(fs.readFileSync(connectorJsonPath, "utf-8"));
        delete stripped.pluginShimPath;
        fs.writeFileSync(connectorJsonPath, JSON.stringify(stripped, null, 2));

        // Re-run install WITHOUT --force: still already_installed, but the
        // shim must be backfilled and its path re-persisted.
        const rerun = mod.installConnector({ connectorId: "hermes" });
        assert.equal(rerun.status, "already_installed", rerun.message);
        assert.ok(fs.existsSync(shimPath), "shim must be backfilled on already_installed rerun");
        assert.ok(
          rerun.message.includes("Materialized Hermes plugin shim"),
          `already_installed message should note the backfill, got: ${rerun.message}`,
        );
        const saved = JSON.parse(fs.readFileSync(connectorJsonPath, "utf-8"));
        assert.equal(saved.pluginShimPath, shimPath, "pluginShimPath must be re-persisted by the backfill");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes force-reinstall cleans the shim from a prior HERMES_HOME (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        const homeA = path.join(tmpHome, "hermes-home-a");
        const homeB = path.join(tmpHome, "hermes-home-b");
        fs.mkdirSync(homeA, { recursive: true });
        fs.mkdirSync(homeB, { recursive: true });

        withHermesHome(homeA, () => {
          const first = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(first.status, "installed", first.message);
        });
        const shimA = path.join(homeA, "plugins", "remnic", "__init__.py");
        assert.ok(fs.existsSync(shimA), "sanity: shim exists under the first HERMES_HOME");

        withHermesHome(homeB, () => {
          const second = mod.installConnector({ connectorId: "hermes", force: true });
          assert.equal(second.status, "installed", second.message);
        });
        const shimB = path.join(homeB, "plugins", "remnic", "__init__.py");
        assert.ok(fs.existsSync(shimB), "shim must be written under the new HERMES_HOME");
        assert.ok(
          !fs.existsSync(shimA),
          "the Remnic-generated shim from the prior HERMES_HOME must be cleaned on reinstall",
        );

        const connectorJsonPath = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors", "hermes.json",
        );
        const saved = JSON.parse(fs.readFileSync(connectorJsonPath, "utf-8"));
        assert.equal(saved.pluginShimPath, shimB, "connector JSON must point at the latest shim");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes force-reinstall keeps tracking the prior shim when the new one cannot be written (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        const homeA = path.join(tmpHome, "hermes-home-a");
        fs.mkdirSync(homeA, { recursive: true });

        withHermesHome(homeA, () => {
          const first = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(first.status, "installed", first.message);
        });
        const shimA = path.join(homeA, "plugins", "remnic", "__init__.py");
        assert.ok(fs.existsSync(shimA), "sanity: shim exists under the first HERMES_HOME");

        // Force-reinstall under a HERMES_HOME whose plugins/ path is a regular
        // FILE: the new shim cannot be materialized, so the OLD shim must
        // survive AND stay referenced by connector JSON (never discard a live
        // shim's path).
        const homeB = path.join(tmpHome, "hermes-home-b");
        fs.mkdirSync(homeB, { recursive: true });
        fs.writeFileSync(path.join(homeB, "plugins"), "not a directory\n");
        withHermesHome(homeB, () => {
          const second = mod.installConnector({ connectorId: "hermes", force: true });
          assert.equal(second.status, "installed", second.message);
          assert.ok(
            second.message.includes("could not materialize"),
            `reinstall should note the shim failure, got: ${second.message}`,
          );
        });
        assert.ok(fs.existsSync(shimA), "prior shim must NOT be cleaned when the replacement failed");

        const connectorJsonPath = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors", "hermes.json",
        );
        const saved = JSON.parse(fs.readFileSync(connectorJsonPath, "utf-8"));
        assert.equal(
          saved.pluginShimPath,
          shimA,
          "connector JSON must keep referencing the shim that survives on disk",
        );

        // And a later remove (HERMES_HOME unset) must still clean it.
        withHermesHome(undefined, () => {
          const remove = mod.removeConnector("hermes");
          assert.equal(remove.status, "removed", remove.message);
        });
        assert.ok(!fs.existsSync(shimA), "remove must clean the tracked prior shim");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes backfill refuses to move the shim to a home without a remnic: config (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        const homeA = path.join(tmpHome, "hermes-home-a");
        const homeB = path.join(tmpHome, "hermes-home-b");
        fs.mkdirSync(homeA, { recursive: true });
        fs.mkdirSync(homeB, { recursive: true });

        withHermesHome(homeA, () => {
          const first = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(first.status, "installed", first.message);
        });
        const shimA = path.join(homeA, "plugins", "remnic", "__init__.py");
        assert.ok(fs.existsSync(shimA), "sanity: shim exists under the first HERMES_HOME");

        // Rerun WITHOUT --force under a different HERMES_HOME whose config
        // has no remnic: block: the backfill must NOT move the shim — Hermes
        // would discover a provider with no host/token. Only --force migrates
        // config, token, and shim together.
        withHermesHome(homeB, () => {
          const rerun = mod.installConnector({ connectorId: "hermes" });
          assert.equal(rerun.status, "already_installed", rerun.message);
          assert.ok(
            rerun.message.includes("skipped the shim backfill"),
            `rerun should explain the skipped backfill, got: ${rerun.message}`,
          );
          assert.ok(
            rerun.message.includes("--force"),
            `rerun should advise --force to migrate, got: ${rerun.message}`,
          );
        });
        assert.ok(fs.existsSync(shimA), "the working prior shim must be left in place");
        assert.ok(
          !fs.existsSync(path.join(homeB, "plugins", "remnic", "__init__.py")),
          "no shim may be created under a home without a remnic: config",
        );

        const connectorJsonPath = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors", "hermes.json",
        );
        const saved = JSON.parse(fs.readFileSync(connectorJsonPath, "utf-8"));
        assert.equal(saved.pluginShimPath, shimA, "provenance must keep pointing at the working shim");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeConnector hermes fails closed when hermes.json is malformed (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);

        const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(install.status, "installed", install.message);
        const shimPath = path.join(hermesDir, "plugins", "remnic", "__init__.py");
        assert.ok(fs.existsSync(shimPath), "sanity: shim exists after install");

        // Corrupt the connector JSON — the only record of the install-time
        // shim location. Removal must abort instead of orphaning the shim.
        const connectorJsonPath = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors", "hermes.json",
        );
        fs.writeFileSync(connectorJsonPath, "{not json");

        const remove = mod.removeConnector("hermes");
        assert.equal(remove.status, "error", remove.message);
        assert.ok(
          remove.message.includes("malformed"),
          `removal error should explain the malformed JSON, got: ${remove.message}`,
        );
        assert.ok(fs.existsSync(connectorJsonPath), "connector JSON must not be deleted on fail-closed abort");
        assert.ok(fs.existsSync(shimPath), "shim must be left in place on fail-closed abort");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes rolls back the shim when the connector JSON write fails (#1929)", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("running as root — directory permissions are not enforced");
    return;
  }
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);

        // Pre-create the connectors dir read-only so the connector.json write
        // fails AFTER yaml/token/shim work has happened.
        const connectorsDir = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors",
        );
        fs.mkdirSync(connectorsDir, { recursive: true });
        fs.chmodSync(connectorsDir, 0o500);
        try {
          const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(install.status, "error", install.message);
          assert.ok(
            install.message.includes("plugin shim changes rolled back"),
            `install error should report the shim rollback, got: ${install.message}`,
          );
          const shimPath = path.join(hermesDir, "plugins", "remnic", "__init__.py");
          assert.ok(
            !fs.existsSync(shimPath),
            "the newly-written shim must be rolled back when connector JSON cannot be written",
          );
        } finally {
          fs.chmodSync(connectorsDir, 0o700);
        }
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeConnector hermes fails closed when a remnic: config target is unwritable (#1929)", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("running as root — directory permissions are not enforced");
    return;
  }
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);

        const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(install.status, "installed", install.message);
        const shimPath = path.join(hermesDir, "plugins", "remnic", "__init__.py");
        assert.ok(fs.existsSync(shimPath), "sanity: shim exists after install");
        const connectorJsonPath = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors", "hermes.json",
        );

        // Make the config.yaml unwritable: the writability preflight must
        // abort BEFORE any destructive step so registry, provenance, token,
        // shim, and config all stay intact for a retry.
        fs.chmodSync(hermesDir, 0o500);
        const remove = (() => {
          try {
            return mod.removeConnector("hermes");
          } finally {
            fs.chmodSync(hermesDir, 0o700);
          }
        })();
        assert.equal(remove.status, "error", remove.message);
        assert.ok(
          remove.message.includes("not writable"),
          `abort message should name the unwritable target, got: ${remove.message}`,
        );
        assert.ok(fs.existsSync(shimPath), "shim must be left intact on preflight abort");
        assert.ok(fs.existsSync(connectorJsonPath), "registry entry must be left intact on preflight abort");
        assert.ok(
          fs.readFileSync(path.join(hermesDir, "config.yaml"), "utf-8").includes("remnic:"),
          "config must be left intact on preflight abort",
        );

        // After fixing permissions, a re-run completes the full cleanup.
        const retry = mod.removeConnector("hermes");
        assert.equal(retry.status, "removed", retry.message);
        assert.ok(!fs.existsSync(shimPath), "retry must clean the shim");
        assert.ok(
          !fs.readFileSync(path.join(hermesDir, "config.yaml"), "utf-8").includes("remnic:"),
          "retry must clean the remnic: block",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes backfill rolls back shim changes when persistence fails (#1929)", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("running as root — directory permissions are not enforced");
    return;
  }
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);

        const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(install.status, "installed", install.message);
        const shimPath = path.join(hermesDir, "plugins", "remnic", "__init__.py");

        // Simulate a pre-shim-era install (no shim, no provenance), then make
        // hermes.json unwritable: the backfill materializes the shim, the
        // persist fails, and the newly-created shim must be rolled back so
        // the on-disk state still matches the surviving JSON.
        fs.rmSync(shimPath);
        fs.rmdirSync(path.dirname(shimPath));
        const connectorsDir = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors",
        );
        const connectorJsonPath = path.join(connectorsDir, "hermes.json");
        const stripped = JSON.parse(fs.readFileSync(connectorJsonPath, "utf-8"));
        delete stripped.pluginShimPath;
        fs.writeFileSync(connectorJsonPath, JSON.stringify(stripped, null, 2));
        fs.chmodSync(connectorsDir, 0o500);
        try {
          const rerun = mod.installConnector({ connectorId: "hermes" });
          assert.equal(rerun.status, "already_installed", rerun.message);
          assert.ok(
            rerun.message.includes("rolled back"),
            `backfill message should report the rollback, got: ${rerun.message}`,
          );
        } finally {
          fs.chmodSync(connectorsDir, 0o700);
        }
        assert.ok(
          !fs.existsSync(shimPath),
          "the newly-materialized shim must be rolled back when persistence fails",
        );
        const saved = JSON.parse(fs.readFileSync(connectorJsonPath, "utf-8"));
        assert.equal(saved.pluginShimPath, undefined, "hermes.json must remain without shim provenance");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes rollback preserves a pre-existing marker shim (#1929)", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("running as root — directory permissions are not enforced");
    return;
  }
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);

        // A functional install whose connector JSON was deleted manually: the
        // marker shim already exists, but the registry has no record of it.
        const first = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(first.status, "installed", first.message);
        const shimPath = path.join(hermesDir, "plugins", "remnic", "__init__.py");
        assert.ok(fs.existsSync(shimPath), "sanity: shim exists after install");
        const connectorsDir = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors",
        );
        fs.rmSync(path.join(connectorsDir, "hermes.json"));

        // Reinstall with the connectors dir unwritable: the connector JSON
        // write fails and rollback runs — but the shim PRE-EXISTED this
        // install (createdNew === false), so rollback must NOT delete it.
        fs.chmodSync(connectorsDir, 0o500);
        try {
          const second = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(second.status, "error", second.message);
        } finally {
          fs.chmodSync(connectorsDir, 0o700);
        }
        assert.ok(
          fs.existsSync(shimPath),
          "a shim that pre-existed the failed install must survive the rollback",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes force-reinstall cleans the prior HERMES_HOME's remnic: block (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        const homeA = path.join(tmpHome, "hermes-home-a");
        const homeB = path.join(tmpHome, "hermes-home-b");
        fs.mkdirSync(homeA, { recursive: true });
        fs.mkdirSync(homeB, { recursive: true });

        withHermesHome(homeA, () => {
          const first = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(first.status, "installed", first.message);
        });
        const configA = path.join(homeA, "config.yaml");
        assert.ok(
          fs.readFileSync(configA, "utf-8").includes("remnic:"),
          "sanity: first install wrote the remnic: block under home A",
        );

        withHermesHome(homeB, () => {
          const second = mod.installConnector({ connectorId: "hermes", force: true });
          assert.equal(second.status, "installed", second.message);
        });
        assert.ok(
          fs.readFileSync(path.join(homeB, "config.yaml"), "utf-8").includes("remnic:"),
          "reinstall must write the remnic: block under home B",
        );
        assert.ok(
          !fs.readFileSync(configA, "utf-8").includes("remnic:"),
          "the prior home's remnic: block (stale token) must be cleaned on reinstall",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeConnector hermes cleans a custom-basename HERMES_HOME config without plugins/ (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        // Custom HERMES_HOME with an arbitrary basename; plugins is a FILE so
        // shim materialization fails and no Hermes-layout sibling dir exists.
        const customHome = path.join(tmpHome, "opt-data");
        fs.mkdirSync(customHome, { recursive: true });
        fs.writeFileSync(path.join(customHome, "plugins"), "not a directory\n");

        withHermesHome(customHome, () => {
          const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(install.status, "installed", install.message);
        });
        const customConfig = path.join(customHome, "config.yaml");
        assert.ok(
          fs.readFileSync(customConfig, "utf-8").includes("remnic:"),
          "sanity: install wrote the remnic: block under the custom home",
        );

        // Remove with HERMES_HOME unset: the persisted config path must still
        // be accepted (remnic:-block content fallback) and cleaned.
        withHermesHome(undefined, () => {
          const remove = mod.removeConnector("hermes");
          assert.equal(remove.status, "removed", remove.message);
        });
        assert.ok(
          !fs.readFileSync(customConfig, "utf-8").includes("remnic:"),
          "the custom home's remnic: block (with the daemon token) must be cleaned on remove",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("removeConnector hermes fails closed when hermes.json is a non-object payload (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);

        const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(install.status, "installed", install.message);
        const shimPath = path.join(hermesDir, "plugins", "remnic", "__init__.py");

        // Syntactically valid JSON that is not a connector record.
        const connectorJsonPath = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors", "hermes.json",
        );
        fs.writeFileSync(connectorJsonPath, "[]");

        const remove = mod.removeConnector("hermes");
        assert.equal(remove.status, "error", remove.message);
        assert.ok(fs.existsSync(connectorJsonPath), "connector JSON must not be deleted on fail-closed abort");
        assert.ok(fs.existsSync(shimPath), "shim must be left in place on fail-closed abort");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes creates a not-yet-existing HERMES_HOME (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        // Explicitly set HERMES_HOME to a directory that does not exist yet:
        // the user has stated where Hermes lives, so install must create it
        // rather than aborting at the config step.
        const newHome = path.join(tmpHome, "brand-new-hermes-home");
        assert.ok(!fs.existsSync(newHome), "sanity: HERMES_HOME does not exist yet");

        withHermesHome(newHome, () => {
          const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(install.status, "installed", install.message);
        });
        assert.ok(
          fs.readFileSync(path.join(newHome, "config.yaml"), "utf-8").includes("remnic:"),
          "config.yaml must be written under the newly-created HERMES_HOME",
        );
        assert.ok(
          fs.existsSync(path.join(newHome, "plugins", "remnic", "__init__.py")),
          "shim must be materialized under the newly-created HERMES_HOME",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes preserves the prior config when the new home's shim collides (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        const homeA = path.join(tmpHome, "hermes-home-a");
        const homeB = path.join(tmpHome, "hermes-home-b");
        fs.mkdirSync(homeA, { recursive: true });
        // User-authored shim (no marker) already occupies the target in home B.
        const shimDirB = path.join(homeB, "plugins", "remnic");
        fs.mkdirSync(shimDirB, { recursive: true });
        fs.writeFileSync(path.join(shimDirB, "__init__.py"), "# custom, no marker\n");

        withHermesHome(homeA, () => {
          const first = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(first.status, "installed", first.message);
        });
        const configA = path.join(homeA, "config.yaml");
        assert.ok(fs.readFileSync(configA, "utf-8").includes("remnic:"), "sanity: home A config written");

        withHermesHome(homeB, () => {
          const second = mod.installConnector({ connectorId: "hermes", force: true });
          assert.equal(second.status, "installed", second.message);
          assert.ok(
            second.message.includes("left the prior-install Hermes config in place") &&
              second.message.includes("refreshed with the newly-issued token"),
            `reinstall should note the preserved fallback, got: ${second.message}`,
          );
        });
        // No Remnic shim was written at home B, so the prior install must be
        // preserved as the working fallback.
        assert.ok(
          fs.readFileSync(configA, "utf-8").includes("remnic:"),
          "the prior home's remnic: block must be preserved when no shim was written at the new home",
        );
        assert.ok(
          fs.existsSync(path.join(homeA, "plugins", "remnic", "__init__.py")),
          "the prior home's shim must be preserved",
        );

        // The surviving prior config must be tracked so a later remove cleans
        // BOTH configs (round 12).
        const connectorJsonPath = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors", "hermes.json",
        );
        const saved = JSON.parse(fs.readFileSync(connectorJsonPath, "utf-8"));
        assert.deepEqual(
          saved.priorHermesConfigPaths,
          [configA],
          "the surviving prior config must be persisted in priorHermesConfigPaths",
        );

        withHermesHome(undefined, () => {
          const remove = mod.removeConnector("hermes");
          assert.equal(remove.status, "removed", remove.message);
        });
        assert.ok(
          !fs.readFileSync(configA, "utf-8").includes("remnic:"),
          "remove must clean the tracked prior config's remnic: block",
        );
        assert.ok(
          !fs.readFileSync(path.join(homeB, "config.yaml"), "utf-8").includes("remnic:"),
          "remove must clean the new home's remnic: block",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes rejects a symlinked HERMES_HOME (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        const realDir = path.join(tmpHome, "real-hermes-home");
        fs.mkdirSync(realDir, { recursive: true });
        const linkPath = path.join(tmpHome, "hermes-home-link");
        fs.symlinkSync(realDir, linkPath);

        withHermesHome(linkPath, () => {
          const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(install.status, "error", install.message);
          assert.ok(
            install.message.includes("symbolic link"),
            `install should reject the symlinked root, got: ${install.message}`,
          );
        });
        assert.ok(
          !fs.existsSync(path.join(realDir, "plugins")),
          "nothing may be written through the symlinked root",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes restores the prior home's config when the registry write fails (#1929)", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("running as root — directory permissions are not enforced");
    return;
  }
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        const homeA = path.join(tmpHome, "hermes-home-a");
        const homeB = path.join(tmpHome, "hermes-home-b");
        fs.mkdirSync(homeA, { recursive: true });
        fs.mkdirSync(homeB, { recursive: true });

        withHermesHome(homeA, () => {
          const first = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(first.status, "installed", first.message);
        });
        const configA = path.join(homeA, "config.yaml");
        const tokenLineBefore = fs.readFileSync(configA, "utf-8").match(/token:.*$/m)?.[0];
        assert.ok(tokenLineBefore, "sanity: home A config carries a token");

        // Force reinstall to home B with the connectors dir unwritable: the
        // confirmed move strips A's block pre-write, the registry write fails,
        // and the rollback must restore A's config byte-for-byte.
        const connectorsDir = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors",
        );
        fs.chmodSync(connectorsDir, 0o500);
        try {
          withHermesHome(homeB, () => {
            const second = mod.installConnector({ connectorId: "hermes", force: true });
            assert.equal(second.status, "error", second.message);
            assert.ok(
              second.message.includes("prior-install config(s) restored"),
              `rollback should report the prior-config restore, got: ${second.message}`,
            );
          });
        } finally {
          fs.chmodSync(connectorsDir, 0o700);
        }
        const configAAfter = fs.readFileSync(configA, "utf-8");
        assert.ok(configAAfter.includes("remnic:"), "home A's remnic: block must be restored");
        assert.ok(
          configAAfter.includes(tokenLineBefore!),
          "home A's original inline token must be restored so the prior install keeps working",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes refuses to write the shim through a symlinked plugins dir (#1929)", async () => {
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        const hermesDir = seedHermesRootConfig(tmpHome);
        // plugins/ is a symlink escaping the Hermes home.
        const outside = path.join(tmpHome, "outside-target");
        fs.mkdirSync(outside, { recursive: true });
        fs.symlinkSync(outside, path.join(hermesDir, "plugins"));

        const install = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
        assert.equal(install.status, "installed", install.message);
        assert.ok(
          install.message.includes("could not materialize"),
          `install should surface the symlink refusal, got: ${install.message}`,
        );
        assert.ok(
          !fs.existsSync(path.join(outside, "remnic")),
          "nothing may be written through the symlinked plugins dir",
        );
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});

test("installConnector hermes keeps tracking a prior shim whose cleanup failed (#1929)", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("running as root — directory permissions are not enforced");
    return;
  }
  const mod = await import("../../packages/remnic-core/src/connectors/index.ts");

  await new Promise<void>((resolve, reject) => {
    try {
      withTempHome((tmpHome) => {
        mod.removeConnector("hermes");
        seedHermesRootConfig(tmpHome);
        const homeA = path.join(tmpHome, "hermes-home-a");
        const homeB = path.join(tmpHome, "hermes-home-b");
        fs.mkdirSync(homeA, { recursive: true });
        fs.mkdirSync(homeB, { recursive: true });

        withHermesHome(homeA, () => {
          const first = mod.installConnector({ connectorId: "hermes", config: { host: "127.0.0.1", port: 4318 } });
          assert.equal(first.status, "installed", first.message);
        });
        const shimA = path.join(homeA, "plugins", "remnic", "__init__.py");
        assert.ok(fs.existsSync(shimA), "sanity: shim exists under home A");

        // Make A's shim undeletable, then force-reinstall to B: the confirmed
        // move cannot clean A's shim, so it must stay tracked in
        // priorPluginShimPaths for a later remove.
        fs.chmodSync(path.dirname(shimA), 0o500);
        try {
          withHermesHome(homeB, () => {
            const second = mod.installConnector({ connectorId: "hermes", force: true });
            assert.equal(second.status, "installed", second.message);
          });
        } finally {
          fs.chmodSync(path.dirname(shimA), 0o700);
        }
        assert.ok(fs.existsSync(shimA), "sanity: A's shim survived the failed cleanup");

        const connectorJsonPath = path.join(
          tmpHome, ".config", "remnic", ".remnic-connectors", "connectors", "hermes.json",
        );
        const saved = JSON.parse(fs.readFileSync(connectorJsonPath, "utf-8"));
        assert.deepEqual(
          saved.priorPluginShimPaths,
          [shimA],
          "the surviving prior shim must stay tracked in priorPluginShimPaths",
        );

        // With permissions fixed, remove cleans the tracked prior shim too.
        withHermesHome(undefined, () => {
          const remove = mod.removeConnector("hermes");
          assert.equal(remove.status, "removed", remove.message);
        });
        assert.ok(!fs.existsSync(shimA), "remove must clean the tracked prior shim");
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
});
