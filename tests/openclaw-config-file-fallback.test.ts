import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { makeTempDirSync } from "./helpers/tmp-dir.mjs";
import {
  captureOpenClawRegistrationApi,
  disableRegisterMigrationForCaptureTest,
  restoreOpenClawRegistrationGlobals,
  restoreRegisterMigrationForCaptureTest,
  saveAndResetOpenClawRegistrationGlobals,
  type CapturedOpenClawApi,
  type GatewayConfigObject,
} from "./helpers/openclaw-registration-harness.js";

// Contract coverage for the openclaw.json file-fallback hacks (#3612/#3613),
// audited against the landed gateway-entry gate in register()/start():
//
// - The gateway-passed plugin entry (api.config → resolveRemnicOpenClawPlugin-
//   Entry) is the SOLE config source whenever it resolves an entry. File-only
//   keys must never leak into the effective config — neither plugin config
//   keys (test 1) nor the hooks policy (tests 3–4) — because the resolved
//   file (OPENCLAW_CONFIG_PATH / ~/.openclaw/openclaw.json) may not even be
//   the file the gateway loaded.
// - The on-disk file remains a fallback ONLY for gateways that pass no
//   plugin entry at all (tests 2 and 5) — the retained escape hatch until
//   upstream reliably passes the full entry, at which point the
//   loadPluginEntryFromFile/loadRawConfigFromFile fallbacks can be deleted
//   and tests 2 and 5 removed with it.

const CONFIG_PATH_ENV = "OPENCLAW_CONFIG_PATH";
const ALT_CONFIG_PATH_ENV = "OPENCLAW_ENGRAM_CONFIG_PATH";

function writeGatewayEntry(
  dir: string,
  entry: GatewayConfigObject,
): string {
  const configPath = path.join(dir, "openclaw.json");
  writeFileSync(
    configPath,
    `${JSON.stringify({
      plugins: {
        entries: {
          "openclaw-remnic": entry,
        },
      },
    })}\n`,
  );
  return configPath;
}

async function registerWithConfig(options: {
  pluginConfig?: GatewayConfigObject;
  config?: GatewayConfigObject;
  /** Full plugins.entries["openclaw-remnic"] value written to the on-disk file. */
  fileEntry?: GatewayConfigObject;
  /** Shorthand: writes `{ config: fileEntryConfig }` as the on-disk entry. */
  fileEntryConfig?: GatewayConfigObject;
  omitGatewayEntry?: boolean;
  gatewayEntry?: GatewayConfigObject;
}): Promise<{ capture: CapturedOpenClawApi; infoLines: string[] }> {
  const saved = saveAndResetOpenClawRegistrationGlobals();
  const previousMigration = disableRegisterMigrationForCaptureTest();
  const previousConfigPath = process.env[CONFIG_PATH_ENV];
  const previousAltConfigPath = process.env[ALT_CONFIG_PATH_ENV];
  const infoLines: string[] = [];
  let capture: CapturedOpenClawApi | undefined;
  try {
    {
      const dir = makeTempDirSync("openclaw-config-fallback-");
      if (options.fileEntry !== undefined) {
        process.env[CONFIG_PATH_ENV] = writeGatewayEntry(dir, options.fileEntry);
      } else if (options.fileEntryConfig !== undefined) {
        process.env[CONFIG_PATH_ENV] = writeGatewayEntry(dir, {
          config: options.fileEntryConfig,
        });
      } else {
        // Point the file fallback at an empty dir so a real ~/.openclaw
        // file can never leak into the test.
        process.env[CONFIG_PATH_ENV] = path.join(dir, "openclaw.json");
      }
      delete process.env[ALT_CONFIG_PATH_ENV];

      capture = captureOpenClawRegistrationApi({
        pluginConfig: options.pluginConfig,
        config: options.config,
        omitGatewayEntry: options.omitGatewayEntry,
        gatewayEntry: options.gatewayEntry,
        logger: {
          debug: () => {},
          info: (...args: unknown[]) => infoLines.push(args.map(String).join(" ")),
          warn: () => {},
          error: () => {},
        },
      });

      // Dynamic import on purpose: the plugin module must load AFTER the
      // env vars and registration globals above are in place (module-level
      // init captures them) — this test exercises exactly that boundary.
      const { default: plugin } = await import("../src/index.js");
      // SAFETY: the harness builds capture.api to the gateway API shape that
      // register() receives at runtime; the assertion is the test boundary.
      plugin.register(capture.api as never);
    }
  } finally {
    if (previousConfigPath === undefined) delete process.env[CONFIG_PATH_ENV];
    else process.env[CONFIG_PATH_ENV] = previousConfigPath;
    if (previousAltConfigPath === undefined) delete process.env[ALT_CONFIG_PATH_ENV];
    else process.env[ALT_CONFIG_PATH_ENV] = previousAltConfigPath;
    restoreRegisterMigrationForCaptureTest(previousMigration);
    restoreOpenClawRegistrationGlobals(saved);
  }
  assert.ok(capture, "capture harness should be initialized before register()");
  return { capture, infoLines };
}

function initLine(infoLines: string[]): string {
  // Names the `initialized (debug=…)` summary format register() emits —
  // the only observable projection of the effective debug config here.
  const line = infoLines.find((l) => l.includes("initialized (debug="));
  assert.ok(line, "register() should emit the initialized config summary line");
  return line;
}

function registersBeforePromptBuild(capture: CapturedOpenClawApi): boolean {
  return capture.registrationNames("on").includes("before_prompt_build");
}

test("gateway-supplied plugin entry is the sole config source: file-only keys must not leak", async () => {
  // The gateway passes a plugin entry that does not enable debug logging. A
  // stale openclaw.json on disk still authors `debug: true`.
  //
  // Pin of the landed register()/start() gate: the gateway-resolved entry
  // config wins, and the file is never consulted — its keys (here
  // `debug`, and a memoryDir the gateway never sent) must stay inert.
  const { infoLines } = await registerWithConfig({
    pluginConfig: { memoryDir: "/tmp/gateway-managed" },
    fileEntryConfig: { debug: true, memoryDir: "/tmp/stale-file" },
  });

  assert.equal(
    initLine(infoLines).includes("debug=false"),
    true,
    `file-authored \`debug: true\` leaked into the effective config even though the gateway supplied the plugin entry: ${initLine(infoLines)}`,
  );
});

test("file fallback still applies when the gateway passes no plugin entry", async () => {
  // Characterization of the retained workaround: a legacy gateway that does
  // not surface the plugin entry in api.config leaves the on-disk entry as
  // the only config source available, and it must keep working until the
  // root fix lands upstream (then this test is deleted with the fallback).
  const { infoLines } = await registerWithConfig({
    pluginConfig: {},
    omitGatewayEntry: true,
    fileEntryConfig: { debug: true },
  });

  assert.equal(
    initLine(infoLines).includes("debug=true"),
    true,
    `file fallback should still supply config when the gateway passes no entry: ${initLine(infoLines)}`,
  );
});

test("gateway-managed entry blocks the file-backed hooks policy: file-only allowPromptInjection must not leak", async () => {
  // The gateway supplies a plugin entry (with config) but authors no
  // `hooks` policy on it. A stale openclaw.json on the plugin's host
  // authors `hooks.allowPromptInjection = false`.
  //
  // Failing-first for the readPluginHooksPolicy gap (#3612/#3613 class):
  // the file fallback was consulted even though the gateway supplied its
  // own entry, so the locally-authored policy silently disabled the recall
  // hook (useMemoryPromptSection and the capability-only path both gate on
  // it). Gateway-managed entry ⇒ the file's hooks policy must be inert and
  // before_prompt_build must register as usual.
  const { capture } = await registerWithConfig({
    pluginConfig: { memoryDir: "/tmp/gateway-managed" },
    fileEntry: {
      config: { debug: false },
      hooks: { allowPromptInjection: false },
    },
  });

  assert.equal(
    registersBeforePromptBuild(capture),
    true,
    "file-authored `hooks.allowPromptInjection: false` leaked into the effective policy even though the gateway supplied the plugin entry — before_prompt_build was not registered",
  );
});

test("gateway-authored hooks policy wins over a stale file copy", async () => {
  // Precedence pin: when the gateway entry authors its own hooks policy,
  // it wins over the file even when the file disagrees.
  const { capture } = await registerWithConfig({
    pluginConfig: {},
    gatewayEntry: {
      config: {},
      hooks: { allowPromptInjection: true },
    },
    fileEntry: {
      config: {},
      hooks: { allowPromptInjection: false },
    },
  });

  assert.equal(
    registersBeforePromptBuild(capture),
    true,
    "gateway-authored hooks policy must win over the file-backed copy — before_prompt_build was not registered",
  );
});

test("file hooks policy still applies when the gateway passes no plugin entry", async () => {
  // Characterization of the retained workaround, hooks side: with no
  // gateway entry, the file-backed policy remains the only policy source
  // and must keep gating the recall hook.
  const { capture } = await registerWithConfig({
    pluginConfig: {},
    omitGatewayEntry: true,
    fileEntry: {
      config: {},
      hooks: { allowPromptInjection: false },
    },
  });

  assert.equal(
    registersBeforePromptBuild(capture),
    false,
    "file-backed hooks policy should still gate the recall hook when the gateway passes no plugin entry",
  );
});
