import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadConfig, resolveConfigPath } from "./config.js";

test("recall-timeout config comments describe automatic recovery, not permanent disablement", () => {
  const source = fs.readFileSync(new URL("./config.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /permanently|process lifetime/);
  assert.match(source, /5 minute cooldown/);
});

test("resolveConfigPath uses the Pi extension config location by default", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-home-"));
  try {
    assert.equal(
      resolveConfigPath({ env: { HOME: home } }),
      path.join(home, ".pi", "agent", "extensions", "remnic", "remnic.config.json"),
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("resolveConfigPath honors REMNIC_OMP_CONFIG for omp direct loads", () => {
  assert.equal(
    resolveConfigPath({
      env: { HOME: "/home/alice", REMNIC_OMP_CONFIG: "/x/omp/remnic.config.json" },
    }),
    "/x/omp/remnic.config.json",
  );
});

test("resolveConfigPath prefers REMNIC_PI_CONFIG over REMNIC_OMP_CONFIG", () => {
  assert.equal(
    resolveConfigPath({
      env: {
        HOME: "/home/alice",
        REMNIC_PI_CONFIG: "/pi/remnic.config.json",
        REMNIC_OMP_CONFIG: "/omp/remnic.config.json",
      },
    }),
    "/pi/remnic.config.json",
  );
});

test("resolveConfigPath honors Pi agent directory overrides", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-roots-"));
  try {
    const home = path.join(root, "home");
    const codingAgentDir = path.join(root, "coding-agent");
    const agentHome = path.join(root, "agent-home");
    const piHome = path.join(root, "pi-home");

    assert.equal(
      resolveConfigPath({
        env: {
          HOME: home,
          PI_CODING_AGENT_DIR: codingAgentDir,
          PI_AGENT_HOME: path.join(root, "wrong-agent-home"),
          PI_HOME: path.join(root, "wrong-pi-home"),
        },
      }),
      path.join(codingAgentDir, "extensions", "remnic", "remnic.config.json"),
    );
    assert.equal(
      resolveConfigPath({ env: { HOME: home, PI_AGENT_HOME: agentHome } }),
      path.join(agentHome, "extensions", "remnic", "remnic.config.json"),
    );
    assert.equal(
      resolveConfigPath({ env: { HOME: home, PI_HOME: piHome } }),
      path.join(piHome, "agent", "extensions", "remnic", "remnic.config.json"),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveConfigPath expands tilde in explicit and env config paths", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-tilde-home-"));
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = home;

    assert.equal(
      resolveConfigPath({ configPath: "~/custom/remnic.config.json", env: {} }),
      path.join(home, "custom", "remnic.config.json"),
    );
    assert.equal(
      resolveConfigPath({ env: { REMNIC_PI_CONFIG: "~/env/remnic.config.json" } }),
      path.join(home, "env", "remnic.config.json"),
    );
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadConfig reads a tilde-expanded env config path", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-tilde-load-"));
  const previousHome = process.env.HOME;
  const configPath = path.join(home, "env", "remnic.config.json");
  try {
    process.env.HOME = home;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ authToken: "remnic_pi_tilde" }));

    const config = loadConfig({ env: { REMNIC_PI_CONFIG: "~/env/remnic.config.json" } });

    assert.equal(config.authToken, "remnic_pi_tilde");
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadConfig defaults request timeout high enough for warmed-up recall", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-default-timeout-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, JSON.stringify({}));

    const config = loadConfig({ configPath, env: {} });

    assert.equal(config.requestTimeoutMs, 60000);
    assert.equal(config.startupRequestTimeoutMs, 1000);
    assert.equal(config.recallTimeoutThreshold, 7);
    assert.equal(config.recallTimeoutWindow, 10);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig merges file values and coerces boolean-like strings", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        remnicDaemonUrl: "http://127.0.0.1:9999/",
        authToken: "remnic_pi_test",
        namespace: "work",
        recallEnabled: "false",
        observeSkipExtraction: "1",
        mcpToolsEnabled: "0",
        recallTopK: "50",
        requestTimeoutMs: "10",
        startupRequestTimeoutMs: "20",
        firstTurnRecallBudgetMs: "0",
        recallTimeoutThreshold: "3",
        recallTimeoutWindow: "5",
      }),
    );

    const config = loadConfig({ configPath, env: {} });

    assert.equal(config.remnicDaemonUrl, "http://127.0.0.1:9999");
    assert.equal(config.authToken, "remnic_pi_test");
    assert.equal(config.namespace, "work");
    assert.equal(config.recallEnabled, false);
    assert.equal(config.observeSkipExtraction, true);
    assert.equal(config.mcpToolsEnabled, false);
    assert.equal(config.recallTopK, 50);
    assert.equal(config.requestTimeoutMs, 10);
    assert.equal(config.startupRequestTimeoutMs, 20);
    assert.equal(config.firstTurnRecallBudgetMs, 0);
    assert.equal(config.recallTimeoutThreshold, 3);
    assert.equal(config.recallTimeoutWindow, 5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig fails closed on malformed config files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-bad-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, "{not-json");

    assert.throws(
      () => loadConfig({ configPath, env: { REMNIC_DAEMON_URL: "http://127.0.0.1:5555" } }),
      /Failed to load Remnic Pi config/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig fails closed when config file is not an object", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-shape-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, "[]");

    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /expected a JSON object/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig fails closed on invalid boolean gate values", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-bool-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, JSON.stringify({ observeEnabled: "flase" }));

    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid boolean value for Remnic Pi config field observeEnabled/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig fails closed on invalid daemon URL values", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-daemon-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, JSON.stringify({ remnicDaemonUrl: 4318 }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid URL value for Remnic Pi config field remnicDaemonUrl/,
    );

    fs.writeFileSync(configPath, JSON.stringify({ remnicDaemonUrl: "not-a-url" }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid URL value for Remnic Pi config field remnicDaemonUrl/,
    );

    fs.writeFileSync(configPath, JSON.stringify({}));
    assert.throws(
      () => loadConfig({ configPath, env: { REMNIC_DAEMON_URL: "not-a-url" } }),
      /Invalid URL value for Remnic Pi config field REMNIC_DAEMON_URL/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig fails closed on invalid auth token values", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-token-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, JSON.stringify({ authToken: ["remnic_pi_token"] }));

    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid string value for Remnic Pi config field authToken/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig fails closed on invalid recall modes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-recall-mode-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, JSON.stringify({ recallMode: "no-recall" }));

    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid recallMode value for Remnic Pi config/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig fails closed on invalid numeric values", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-number-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, JSON.stringify({ recallTopK: "abc" }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid numeric value for Remnic Pi config field recallTopK/,
    );

    fs.writeFileSync(configPath, JSON.stringify({ recallBudgetChars: 0 }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid numeric value for Remnic Pi config field recallBudgetChars/,
    );

    fs.writeFileSync(configPath, JSON.stringify({ requestTimeoutMs: 10.5 }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid numeric value for Remnic Pi config field requestTimeoutMs/,
    );

    fs.writeFileSync(configPath, JSON.stringify({ startupRequestTimeoutMs: "slow" }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid numeric value for Remnic Pi config field startupRequestTimeoutMs/,
    );

    fs.writeFileSync(configPath, JSON.stringify({ recallTopK: true }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid numeric value for Remnic Pi config field recallTopK/,
    );

    fs.writeFileSync(configPath, JSON.stringify({ recallTopK: [5] }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid numeric value for Remnic Pi config field recallTopK/,
    );
    fs.writeFileSync(configPath, JSON.stringify({ recallTimeoutThreshold: 0 }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid numeric value for Remnic Pi config field recallTimeoutThreshold/,
    );

    fs.writeFileSync(configPath, JSON.stringify({ recallTimeoutWindow: "slow" }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid numeric value for Remnic Pi config field recallTimeoutWindow/,
    );

    fs.writeFileSync(configPath, JSON.stringify({ recallTimeoutThreshold: 6, recallTimeoutWindow: 5 }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /threshold \(6\) cannot exceed window \(5\)/,
    );

    fs.writeFileSync(configPath, JSON.stringify({ recallTimeoutThreshold: 5, recallTimeoutWindow: 5 }));
    assert.equal(loadConfig({ configPath, env: {} }).recallTimeoutThreshold, 5);

    fs.writeFileSync(configPath, JSON.stringify({ recallTimeoutThreshold: 1, recallTimeoutWindow: 1 }));
    const minimumBreakerConfig = loadConfig({ configPath, env: {} });
    assert.equal(minimumBreakerConfig.recallTimeoutThreshold, 1);
    assert.equal(minimumBreakerConfig.recallTimeoutWindow, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig fails closed on invalid namespace values", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-namespace-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, JSON.stringify({ namespace: ["work"] }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid string value for Remnic Pi config field namespace/,
    );

    fs.writeFileSync(configPath, JSON.stringify({ namespace: "   " }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid string value for Remnic Pi config field namespace/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig derives turnRequestTimeoutMs from requestTimeoutMs when unset (review codex)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-turn-derive-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    // Existing install that lowered requestTimeoutMs below the 20s turn default.
    fs.writeFileSync(configPath, JSON.stringify({ requestTimeoutMs: 5000 }));
    const cfg = loadConfig({ configPath, env: {} });
    assert.equal(cfg.requestTimeoutMs, 5000);
    assert.equal(cfg.turnRequestTimeoutMs, 5000, "turn budget tracks the lowered request timeout, not the 20s default");

    // Default requestTimeoutMs (60000) keeps the 20s turn default.
    fs.writeFileSync(configPath, JSON.stringify({}));
    const def = loadConfig({ configPath, env: {} });
    assert.equal(def.turnRequestTimeoutMs, 20000, "default turn budget stays 20s when request timeout is default");

    // An explicit turnRequestTimeoutMs always wins.
    fs.writeFileSync(configPath, JSON.stringify({ requestTimeoutMs: 5000, turnRequestTimeoutMs: 8000 }));
    const explicit = loadConfig({ configPath, env: {} });
    assert.equal(explicit.turnRequestTimeoutMs, 8000, "explicit turn budget is honored over the derived fallback");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig accepts observeMaxRetries: 0 to disable retries (review codex)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-zero-retries-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, JSON.stringify({ observeMaxRetries: 0 }));
    const cfg = loadConfig({ configPath, env: {} });
    assert.equal(cfg.observeMaxRetries, 0, "zero is a valid 'disable retries' value");

    // A negative value is still rejected.
    fs.writeFileSync(configPath, JSON.stringify({ observeMaxRetries: -1 }));
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /Invalid numeric value for Remnic Pi config field observeMaxRetries/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an empty observeOutboxPath resolves to the documented default instead of throwing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-outbox-config-"));
  try {
    const configPath = path.join(dir, "remnic.config.json");
    fs.writeFileSync(configPath, JSON.stringify({ authToken: "t", observeOutboxPath: "" }), "utf8");
    const config = loadConfig({ configPath, env: {} });
    assert.equal(config.observeOutboxPath, undefined, "empty means the Pi-home default applies at runtime");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig reads principal from file and REMNIC_PI_PRINCIPAL env", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-principal-config-"));
  try {
    const filePath = path.join(dir, "remnic.config.json");
    fs.writeFileSync(filePath, JSON.stringify({ principal: "lane-a@host-b" }), "utf8");
    assert.equal(loadConfig({ configPath: filePath, env: {} }).principal, "lane-a@host-b");
    assert.equal(
      loadConfig({ configPath: filePath, env: { REMNIC_PI_PRINCIPAL: "env-principal" } }).principal,
      "lane-a@host-b",
      "file value takes precedence over env, matching authToken",
    );

    const emptyPath = path.join(dir, "empty.config.json");
    fs.writeFileSync(emptyPath, JSON.stringify({}), "utf8");
    assert.equal(
      loadConfig({ configPath: emptyPath, env: { REMNIC_PI_PRINCIPAL: "env-principal" } }).principal,
      "env-principal",
    );
    assert.equal(loadConfig({ configPath: emptyPath, env: {} }).principal, undefined);
    assert.equal(
      loadConfig({ configPath: emptyPath, env: { REMNIC_PI_PRINCIPAL: "" } }).principal,
      undefined,
      "empty env var means unset, matching authToken (Kilo review)",
    );

    const derived = loadConfig({ configPath: emptyPath, env: { HERDR_PANE_ID: "w7F:p1" } }).principal;
    assert.match(derived ?? "", /^w7F:p1@.+$/, "HERDR_PANE_ID derives <pane>@<host> when unset elsewhere");
    assert.equal(
      loadConfig({ configPath: emptyPath, env: { HERDR_PANE_ID: "w7F:p1", REMNIC_PI_PRINCIPAL: "env-principal" } })
        .principal,
      "env-principal",
      "explicit env beats derivation",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig rejects principals the transport or daemon cannot carry", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-principal-invalid-"));
  try {
    const emptyPath = path.join(dir, "empty.config.json");
    fs.writeFileSync(emptyPath, JSON.stringify({}), "utf8");

    const badFile = path.join(dir, "bad.config.json");
    fs.writeFileSync(badFile, JSON.stringify({ principal: "writer-α" }), "utf8");
    assert.throws(
      () => loadConfig({ configPath: badFile, env: {} }),
      /principal/i,
      "non-ASCII principal fails at load: Headers.set would throw on every request otherwise",
    );

    assert.throws(
      () => loadConfig({ configPath: emptyPath, env: { REMNIC_PI_PRINCIPAL: "bad principal" } }),
      /principal/i,
      "whitespace fails the daemon's trust-boundary contract at load",
    );

    assert.equal(
      loadConfig({ configPath: emptyPath, env: { HERDR_PANE_ID: "bad pane" } }).principal,
      undefined,
      "an underivable pane id degrades to unset rather than crashing pane startup",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cleartext gate messages redact URL userinfo/path/query to origin (rejection)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-redact-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, JSON.stringify({ authToken: "tok" }));
    let message = "";
    try {
      loadConfig({
        configPath,
        env: { REMNIC_DAEMON_URL: "http://user:hunter2@192.168.1.10:4318/p/riv?token=shh#frag" },
      });
      assert.fail("expected gate rejection");
    } catch (err) {
      // SAFETY: the gate throws plain Error objects; err is not a non-Error throw.
      message = String((err as Error).message);
    }
    assert.doesNotMatch(message, /hunter2|token=shh|\/p\/riv|#frag|user@/);
    assert.match(message, /http:\/\/192\.168\.1\.10:4318/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("cleartext gate messages redact URL userinfo/path/query to origin (opt-in warning)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-redact-warn-"));
  const configPath = path.join(root, "remnic.config.json");
  const warnings: string[] = [];
  const origWrite = process.stderr.write;
  // SAFETY: captureWrite matches the (string|Uint8Array, encoding?, cb?) => boolean
  // overload shape process.stderr.write is invoked with in applyCleartextHttpGate;
  // calls with other overload forms still land in warnings and return true.
  process.stderr.write = ((chunk: Uint8Array | string) => {
    warnings.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    fs.writeFileSync(configPath, JSON.stringify({ authToken: "tok" }));
    const cfg = loadConfig({
      configPath,
      env: {
        REMNIC_DAEMON_URL: "http://user:hunter2@192.168.1.10:4318/p/riv?token=shh#frag",
        REMNIC_MCP_ALLOW_CLEARTEXT_HTTP: "1",
      },
    });
    assert.equal(cfg.remnicDaemonUrl, "http://user:hunter2@192.168.1.10:4318/p/riv?token=shh#frag");
  } finally {
    process.stderr.write = origWrite;
    fs.rmSync(root, { recursive: true, force: true });
  }
  const joined = warnings.join("");
  assert.doesNotMatch(joined, /hunter2|token=shh|\/p\/riv|#frag|user@/);
  assert.match(joined, /http:\/\/192\.168\.1\.10:4318/);
});

test("loadConfig refuses plain http to non-loopback daemon hosts (cleartext token gate)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-config-cleartext-"));
  const configPath = path.join(root, "remnic.config.json");
  try {
    fs.writeFileSync(configPath, JSON.stringify({ authToken: "tok" }));
    assert.throws(
      () => loadConfig({ configPath, env: { REMNIC_DAEMON_URL: "http://192.168.1.10:4318" } }),
      /REMNIC_MCP_ALLOW_CLEARTEXT_HTTP/,
    );
    // Loopback and https pass through.
    assert.equal(
      loadConfig({ configPath, env: { REMNIC_DAEMON_URL: "http://127.0.0.1:4318" } }).remnicDaemonUrl,
      "http://127.0.0.1:4318",
    );
    assert.equal(
      loadConfig({ configPath, env: { REMNIC_DAEMON_URL: "https://remnic.example.com:4318" } }).remnicDaemonUrl,
      "https://remnic.example.com:4318",
    );
    // Explicit opt-in proceeds with a warning on stderr.
    const warnings: string[] = [];
    const origWrite = process.stderr.write;
    // SAFETY: captureWrite matches the (string, encoding?, callback?) => boolean
    // overload shape process.stderr.write is invoked with in loadConfig; any
    // call with other overload forms still lands in warnings and returns true.
    const captureWrite = (
      chunk: Uint8Array | string,
      _encoding?: BufferEncoding | ((err?: Error | null) => void),
      _cb?: (err?: Error | null) => void,
    ): boolean => {
      warnings.push(String(chunk));
      return true;
    };
    // SAFETY: captureWrite's shape matches the process.stderr.write overload
    // loadConfig invokes (string|Uint8Array first arg, boolean return); the
    // assertion is to the exact property type, not a fabricated shape.
    process.stderr.write = captureWrite as typeof process.stderr.write;
    try {
      assert.equal(
        loadConfig({ configPath, env: { REMNIC_DAEMON_URL: "http://192.168.1.10:4318", REMNIC_MCP_ALLOW_CLEARTEXT_HTTP: "1" } }).remnicDaemonUrl,
        "http://192.168.1.10:4318",
      );
    } finally {
      process.stderr.write = origWrite;
    }
    assert.match(warnings.join(""), /cleartext/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
