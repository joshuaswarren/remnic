import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { parseActivityConfig } from "../packages/remnic-core/src/activity/config.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const semver = require("semver") as {
  satisfies(version: string, range: string, options?: { includePrerelease?: boolean }): boolean;
  valid(version: unknown): string | null;
  coerce(version: string): unknown;
  compare(a: string, b: string): number;
};
const ROOT = path.resolve(__dirname, "..");
const REQUIRED_RUNTIME_SURFACE_KEYS = [
  "openclawToolsEnabled",
  "openclawToolSnippetMaxChars",
  "sessionTogglesEnabled",
  "initGateTimeoutMs",
  "verboseRecallVisibility",
  "recallTranscriptsEnabled",
  "recallTranscriptRetentionDays",
  "respectBundledActiveMemoryToggle",
  "activeRecallEnabled",
  "activeRecallAgents",
  "activeRecallAllowedChatTypes",
  "activeRecallQueryMode",
  "activeRecallPromptStyle",
  "activeRecallCustomInstruction",
  "activeRecallPromptOverride",
  "activeRecallPromptReplacement",
  "activeRecallPromptAppend",
  "activeRecallMaxSummaryChars",
  "activeRecallRecentUserTurns",
  "activeRecallRecentAssistantTurns",
  "activeRecallRecentUserChars",
  "activeRecallRecentAssistantChars",
  "activeRecallThinking",
  "activeRecallTimeoutMs",
  "activeRecallCacheTtlMs",
  "activeRecallModel",
  "activeRecallModelFallbackPolicy",
  "activeRecallPersistTranscripts",
  "activeRecallTranscriptDir",
  "activeRecallEntityGraphDepth",
  "activeRecallIncludeCausalTrajectories",
  "activeRecallIncludeDaySummary",
  "activeRecallAttachRecallExplain",
  "activeRecallAllowChainedActiveMemory",
];
const OPENCLAW_MANIFEST_PATHS = [
  "openclaw.plugin.json",
  "packages/plugin-openclaw/openclaw.plugin.json",
  "packages/shim-openclaw-engram/openclaw.plugin.json",
];
// August 14, 2026 rolling 60-day policy floor: June 15, 2026. Keep the package
// floor at >=2026.4.1 because it is more permissive than the required window.
const OPENCLAW_SUPPORT_FLOOR_RANGE = ">=2026.4.1";
const OPENCLAW_MIN_HOST_VERSION_FLOOR = ">=2026.4.1";
const OPENCLAW_PACKAGE_EXPECTATIONS = [
  {
    packageJsonPath: "packages/plugin-openclaw/package.json",
    name: "@remnic/plugin-openclaw",
    buildVersion: "2026.12.16",
    install: {
      clawhubSpec: "clawhub:@remnic/plugin-openclaw",
      npmSpec: "@remnic/plugin-openclaw",
    },
  },
  {
    packageJsonPath: "packages/shim-openclaw-engram/package.json",
    name: "@joshuaswarren/openclaw-engram",
    buildVersion: "2026.12.16",
    install: {
      clawhubSpec: "clawhub:@remnic/plugin-openclaw",
      npmSpec: "@joshuaswarren/openclaw-engram",
    },
  },
];
const TOOL_SOURCE_PATHS = [
  "src/tools.ts",
  "src/shared-context-tools.ts",
  "packages/plugin-openclaw/src/openclaw-tools/memory-search-tool.ts",
  "packages/plugin-openclaw/src/openclaw-tools/memory-get-tool.ts",
  "packages/remnic-core/src/lcm/tools.ts",
];

function readManifest(relativePath: string): Record<string, any> {
  const raw = fs.readFileSync(path.join(ROOT, relativePath), "utf-8");
  return JSON.parse(raw) as Record<string, any>;
}

function readRootPackageJson(): Record<string, any> {
  const raw = fs.readFileSync(path.join(ROOT, "package.json"), "utf-8");
  return JSON.parse(raw) as Record<string, any>;
}

function readPackageJson(relativePath: string): Record<string, any> {
  const raw = fs.readFileSync(path.join(ROOT, relativePath), "utf-8");
  return JSON.parse(raw) as Record<string, any>;
}

function readSourceToolNames(): string[] {
  const names = new Set<string>();
  for (const relativePath of TOOL_SOURCE_PATHS) {
    const raw = fs.readFileSync(path.join(ROOT, relativePath), "utf-8");
    for (const match of raw.matchAll(/name:\s*"([a-zA-Z0-9_-]+)"/g)) {
      names.add(match[1]);
    }
    for (const match of raw.matchAll(
      /registerAliasedTool\(\s*api,\s*"([a-zA-Z0-9_-]+)"/g,
    )) {
      const name = match[1];
      names.add(name);
      if (name.startsWith("engram_")) {
        names.add(`remnic_${name.slice("engram_".length)}`);
      }
    }
  }
  return [...names].sort();
}

// OpenClaw rejects plugin manifests at MAX_PLUGIN_MANIFEST_BYTES = 256 KiB.
// The committed openclaw.plugin.json files ship compact for exactly this
// reason; this guard fails the moment schema growth pushes any copy over.
const OPENCLAW_MANIFEST_HARD_CAP_BYTES = 256 * 1024;
for (const manifestPath of OPENCLAW_MANIFEST_PATHS) {
  test(`${manifestPath} stays under the OpenClaw 256 KiB manifest cap`, () => {
    const bytes = fs.statSync(path.join(ROOT, manifestPath)).size;
    assert.ok(
      bytes < OPENCLAW_MANIFEST_HARD_CAP_BYTES,
      `${manifestPath} is ${bytes} bytes; OpenClaw rejects manifests >= ${OPENCLAW_MANIFEST_HARD_CAP_BYTES} bytes`,
    );
  });
}

for (const manifestPath of OPENCLAW_MANIFEST_PATHS) {
  test(`${manifestPath} keeps model defaults aligned with runtime config defaults`, () => {
    const manifest = readManifest(manifestPath);
    const configSchema = manifest.configSchema?.properties ?? {};

    assert.equal(configSchema.model?.default, "gpt-5.5");
    assert.equal(configSchema.recallPlannerModel?.default, "gpt-5.5");
    // Issue #1367 / Option C: LLM recall planning is opt-in (default off).
    assert.equal(configSchema.recallPlannerLlmEnabled?.type, "boolean");
    assert.equal(configSchema.recallPlannerLlmEnabled?.default, false);
  });

  test(`${manifestPath} keeps memory-slot compatibility metadata for older OpenClaw hosts`, () => {
    const manifest = readManifest(manifestPath);

    assert.equal(manifest.kind, "memory");
    assert.deepEqual(manifest.supports, {
      memorySlot: true,
      dreamingSlot: true,
      activeMemory: true,
      heartbeat: true,
      commandsList: true,
      beforeReset: true,
    });
    assert.equal("securityDisclosure" in manifest, false);
  });

  test(`${manifestPath} declares the OpenClaw 2026.5 tool contract`, () => {
    const manifest = readManifest(manifestPath);
    const declaredTools = [...(manifest.contracts?.tools ?? [])].sort();

    assert.deepEqual(
      declaredTools,
      readSourceToolNames(),
      "OpenClaw 2026.5 rejects plugin tools not declared in openclaw.plugin.json#contracts.tools",
    );
  });

  test(`${manifestPath} keeps runtime declarations on supported manifest surfaces`, () => {
    const manifest = readManifest(manifestPath);

    assert.deepEqual(manifest.commandAliases, [
      {
        name: "remnic",
        kind: "runtime-slash",
        cliCommand: "remnic",
      },
    ]);
    assert.deepEqual(manifest.activation, {
      onStartup: false,
      onCommands: ["remnic"],
      onCapabilities: ["tool", "hook"],
    });
    for (const deprecatedKey of [
      "commands",
      "hooks",
      "memoryCapabilities",
      "memoryPromptSections",
      "services",
    ]) {
      assert.equal(
        deprecatedKey in (manifest.contracts ?? {}),
        false,
        `${deprecatedKey} is no longer part of OpenClaw PluginManifestContracts`,
      );
    }
  });

  test(`${manifestPath} declares plugin-mode auth metadata without provider setup ownership`, () => {
    const manifest = readManifest(manifestPath);
    const packageJsonPath = manifestPath === "packages/shim-openclaw-engram/openclaw.plugin.json"
      ? "packages/shim-openclaw-engram/package.json"
      : "packages/plugin-openclaw/package.json";
    const packageJson = readPackageJson(packageJsonPath);

    assert.equal(manifest.name, "Remnic OpenClaw Plugin");
    assert.equal(manifest.version, packageJson.version);
    assert.deepEqual(
      manifest.setup,
      {
        providers: [
          {
            id: "openai",
            authMethods: ["api-key"],
            envVars: ["OPENAI_API_KEY"],
          },
        ],
        requiresRuntime: false,
      },
    );
    assert.equal(
      "providerAuthEnvVars" in manifest,
      true,
      "providerAuthEnvVars remains for older OpenClaw auth probes and must be mirrored by setup.providers[].envVars",
    );
    assert.deepEqual(
      manifest.providerAuthEnvVars,
      {
        openai: ["OPENAI_API_KEY"],
      },
    );
    const expectedAuthChoice = {
      provider: "openai",
      method: "api-key",
      choiceId: "remnic-openai-api-key",
      choiceLabel: "Optional OpenAI API key for Remnic plugin-mode extraction",
      choiceHint:
        "Not needed when Remnic uses the OpenClaw gateway model source. Set only if you intentionally use plugin mode with OpenAI or an OpenAI-compatible endpoint.",
      groupId: "remnic-memory",
      groupLabel: "Remnic memory",
      optionKey: "openaiApiKey",
      cliFlag: "--openai-api-key",
      cliOption: "--openai-api-key <key>",
      cliDescription:
        "Optional OpenAI API key used by Remnic plugin-mode extraction, consolidation, and embedding flows.",
      onboardingScopes: ["text-inference"],
    };
    assert.deepEqual(manifest.providerAuthChoices, [
      expectedAuthChoice,
    ]);
    assert.match(
      manifest.configSchema?.properties?.openaiApiKey?.description ?? "",
      /conversation and memory content/,
      "openaiApiKey schema should disclose that configured model providers may process memory content",
    );
    assert.deepEqual(
      manifest.configSchema?.properties?.openaiApiKey?.anyOf,
      [{ type: "string" }, { const: false }],
      "openaiApiKey schema must accept strings or false, but reject boolean true",
    );
  });

  test(`${manifestPath} accepts slot, reset, and codex compatibility config blocks`, () => {
    const manifest = readManifest(manifestPath);
    const properties = manifest.configSchema?.properties ?? {};

    assert.ok(properties.dreaming, "dreaming config block should exist");
    assert.deepEqual(
      Object.keys(properties.dreaming.properties ?? {}).sort(),
      [
        "enabled",
        "injectRecentCount",
        "journalPath",
        "maxEntries",
        "minIntervalMinutes",
        "narrativeModel",
        "narrativePromptStyle",
        "watchFile",
      ],
    );
    assert.ok(properties.heartbeat, "heartbeat config block should exist");
    assert.deepEqual(
      Object.keys(properties.heartbeat.properties ?? {}).sort(),
      [
        "detectionMode",
        "enabled",
        "gateExtractionDuringHeartbeat",
        "journalPath",
        "maxPreviousRuns",
        "watchFile",
      ],
    );

    assert.ok(properties.slotBehavior, "slotBehavior config block should exist");
    assert.deepEqual(
      Object.keys(properties.slotBehavior.properties ?? {}).sort(),
      ["onSlotMismatch", "requireExclusiveMemorySlot"],
    );

    assert.equal(properties.beforeResetTimeoutMs?.default, 2000);
    assert.equal(properties.initGateTimeoutMs?.default, 30000);
    assert.equal(properties.flushOnResetEnabled?.default, true);
    assert.equal(properties.commandsListEnabled?.default, true);
    assert.deepEqual(
      REQUIRED_RUNTIME_SURFACE_KEYS.filter((key) => !(key in properties)),
      [],
      "runtime-surface manifest must advertise every parser-supported OpenClaw config key",
    );
    assert.deepEqual(
      properties.activeRecallQueryMode?.enum,
      ["recent", "message", "full"],
    );
    assert.deepEqual(
      properties.activeRecallPromptStyle?.enum,
      [
        "balanced",
        "strict",
        "contextual",
        "recall-heavy",
        "precision-heavy",
        "preference-only",
      ],
    );
    assert.deepEqual(
      properties.activeRecallThinking?.enum,
      ["off", "minimal", "low", "medium", "high", "xhigh", "adaptive"],
    );
    assert.equal(properties.activeRecallCacheTtlMs?.minimum, 0);
    assert.equal(properties.activeRecallCacheTtlMs?.default, 15000);

    assert.ok(properties.codexCompat, "codexCompat config block should exist");
    assert.deepEqual(
      Object.keys(properties.codexCompat.properties ?? {}).sort(),
      ["compactionFlushMode", "enabled", "fingerprintDedup", "threadIdBufferKeying"],
    );
    assert.ok(properties.codex, "legacy Codex connector config block should remain available");
    assert.deepEqual(
      Object.keys(properties.codex.properties ?? {}).sort(),
      ["codexHome", "installExtension"],
    );
    assert.deepEqual(properties.codex.properties?.codexHome?.type, ["string", "null"]);
    assert.equal(properties.codex.properties?.codexHome?.default, null);
    assert.equal(properties.codexMaterializeMemories?.default, true);
    assert.equal(properties.codexMaterializeNamespace?.default, "auto");
    assert.equal(properties.codexMaterializeMaxSummaryTokens?.default, 4500);
    assert.equal(properties.codexMaterializeMaxSummaryTokens?.minimum, 0);
    assert.equal(properties.codexMaterializeRolloutRetentionDays?.default, 30);
    assert.equal(properties.codexMaterializeRolloutRetentionDays?.minimum, 0);
    assert.equal(properties.codexMaterializeOnConsolidation?.default, true);
    assert.equal(properties.codexMaterializeOnSessionEnd?.default, true);
    assert.equal(properties.inlineSourceAttributionEnabled?.default, false);
    assert.equal(
      properties.inlineSourceAttributionFormat?.default,
      "[Source: agent={agent}, session={sessionId}, ts={ts}]",
    );

    const maxEntries = properties.dreaming.properties?.maxEntries;
    assert.ok(
      Array.isArray(maxEntries?.anyOf),
      "dreaming.maxEntries should use an explicit 0-or-10+ schema",
    );
    assert.deepEqual(
      maxEntries.anyOf,
      [
        { type: "integer", const: 0 },
        { type: "integer", minimum: 10, maximum: 10000 },
      ],
      "dreaming.maxEntries must allow the runtime disable switch without advertising unsupported 1..9 values",
    );

    const entitySynthesisMaxTokens = properties.entitySynthesisMaxTokens;
    assert.ok(
      Array.isArray(entitySynthesisMaxTokens?.anyOf),
      "entitySynthesisMaxTokens should use an explicit 0-or-10+ schema",
    );
    assert.deepEqual(
      entitySynthesisMaxTokens.anyOf,
      [
        { type: "integer", const: 0 },
        { type: "integer", minimum: 10 },
      ],
      "entitySynthesisMaxTokens must keep 0 as a disable switch without advertising unusable 1..9 values",
    );
    assert.equal(entitySynthesisMaxTokens?.default, 500);

    const briefing = properties.briefing;
    assert.ok(briefing, "briefing config block should exist");
    assert.equal(
      briefing.additionalProperties,
      false,
      "briefing config block must reject unknown keys to prevent silent typo acceptance",
    );
    assert.deepEqual(
      Object.keys(briefing.properties ?? {}).sort(),
      [
        "calendarSource",
        "defaultFormat",
        "defaultWindow",
        "enabled",
        "llmFollowups",
        "maxFollowups",
        "saveByDefault",
        "saveDir",
      ],
    );
    assert.deepEqual(briefing.properties?.defaultFormat?.enum, ["markdown", "json"]);
    assert.equal(briefing.properties?.maxFollowups?.minimum, 0);
    assert.equal(briefing.properties?.maxFollowups?.maximum, 10);
    assert.deepEqual(briefing.properties?.calendarSource?.type, ["string", "null"]);
    assert.deepEqual(briefing.properties?.saveDir?.type, ["string", "null"]);
  });
}

for (const expectation of OPENCLAW_PACKAGE_EXPECTATIONS) {
  test(`${expectation.name} declares expected OpenClaw package install metadata`, () => {
    const packageJson = readPackageJson(expectation.packageJsonPath);
    const openclaw = packageJson.openclaw ?? {};

    assert.equal(packageJson.name, expectation.name);
    assert.deepEqual(openclaw.extensions, ["./dist/index.js"]);
    assert.deepEqual(
      openclaw.runtimeExtensions,
      ["./dist/index.js"],
      "OpenClaw 2026.5.12+ package discovery should have an explicit built runtime entrypoint",
    );
    // compat.pluginApi is read by OpenClaw's installer (clawhub.ts), which
    // splits on whitespace + AND-evaluates and normalizes away the host
    // prerelease suffix, so a single ">=2026.4.1" floor is correct there
    // (issue #1450). It must NOT use "||" — OpenClaw treats that as AND.
    assert.deepEqual(openclaw.compat, {
      pluginApi: OPENCLAW_SUPPORT_FLOOR_RANGE,
    });
    assert.deepEqual(openclaw.build, {
      openclawVersion: expectation.buildVersion,
      pluginSdkVersion: expectation.buildVersion,
    });
    assert.deepEqual(openclaw.install, {
      ...expectation.install,
      defaultChoice: "clawhub",
      minHostVersion: OPENCLAW_MIN_HOST_VERSION_FLOOR,
    });
    // peerDependencies.openclaw is resolved by npm/node-semver (NOT OpenClaw's
    // installer), where ">=2026.4.1" would drop prerelease hosts. It therefore
    // keeps the explicit prerelease-inclusive "||" list and is intentionally
    // decoupled from compat.pluginApi (issue #1450 review).
    const peerRange = packageJson.peerDependencies?.openclaw;
    assert.equal(typeof peerRange, "string", "peerDependencies.openclaw must be a string");
    assert.ok(peerRange.includes(">=2026.4.1"), "peer range must keep the >=2026.4.1 floor");
    for (const host of [
      "2026.4.1",
      "2026.6.1",
      "2026.6.5-beta.2",
      "2026.6.5-beta.3",
      "2026.6.5-beta.5",
      "2026.6.5-beta.6",
      "2026.5.31-beta.4",
      "2026.6.6-beta.2",
      "2026.6.6",
      "2026.6.7-beta.1",
      "2026.6.8-beta.1",
      "2026.6.8-beta.2",
      "2026.6.9-beta.1",
      "2026.6.10-beta.1",
      "2026.6.10-beta.2",
      "2026.6.11-beta.1",
      "2026.12.16",
    ]) {
      assert.equal(
        semver.satisfies(host, peerRange),
        true,
        `peerDependencies.openclaw must accept OpenClaw ${host} under node-semver`,
      );
    }
  });
}

test("OpenClaw support range accepts the stable floor and reviewed prerelease hosts", () => {
  for (const version of [
    "2026.4.1",
    "2026.6.1",
    "2026.4.9-beta.1",
    "2026.5.30-beta.1",
    "2026.5.31-alpha.1",
    "2026.5.31-beta.1",
    "2026.5.31-beta.2",
    "2026.5.31-beta.3",
    "2026.5.31-beta.4",
    "2026.6.1-alpha.1",
    "2026.6.1-alpha.2",
    "2026.6.1-alpha.3",
    "2026.6.1-beta.1",
    "2026.6.1-beta.2",
    "2026.6.1-beta.3",
    "2026.6.2-alpha.1",
    "2026.6.2-alpha.2",
    "2026.6.2-beta.1",
    "2026.6.3-alpha.1",
    "2026.6.4-alpha.1",
    "2026.6.5-alpha.1",
    "2026.6.5-alpha.2",
    "2026.6.5-beta.1",
    "2026.6.5-beta.2",
    "2026.6.5-beta.3",
    "2026.6.5-beta.5",
    "2026.6.5-beta.6",
    "2026.6.6-alpha.1",
    "2026.6.6-beta.2",
    "2026.6.6",
    "2026.6.7-beta.1",
    "2026.6.8-beta.1",
    "2026.6.8-beta.2",
    "2026.6.9-beta.1",
    "2026.6.10-beta.1",
    "2026.6.10-beta.2",
    "2026.6.11-beta.1",
    "2026.12.16",
  ]) {
    assert.equal(
      semver.satisfies(version, OPENCLAW_SUPPORT_FLOOR_RANGE, { includePrerelease: true }),
      true,
      `${version} must satisfy the default semver support range`,
    );
  }
});

// ---------------------------------------------------------------------------
// Regression for issue #1450: compat.pluginApi must pass OpenClaw's OWN
// installer checker, not just node-semver. OpenClaw (clawhub.ts) splits the
// range on whitespace and requires EVERY token to pass — so a `||`-joined OR
// list fails the moment it hits the first `||` token. It also strips the host
// prerelease suffix when the comparator target is a plain version, so a single
// `>=2026.4.1` floor accepts both stable and prerelease hosts.
// ---------------------------------------------------------------------------

// Minimal faithful port of OpenClaw's satisfiesSemverRange / satisfiesComparator.
function openclawReleaseBase(version: string): string {
  // Mirrors OPENCLAW_RELEASE_SUFFIX_PATTERN + numeric-correction: strip a
  // trailing `-<digits>` or `-(alpha|beta|rc).<n>` to the base X.Y.Z.
  const match = /^[vV]?(\d{4}\.\d+\.\d+)(?:-\d+|-(?:alpha|beta|rc)\.\d+)?$/.exec(version.trim());
  return match ? match[1] : version.trim();
}
function openclawSatisfiesComparator(version: string, token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return true;
  const match = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(trimmed);
  if (!match) return false;
  const operator = match[1] ?? "=";
  const target = match[2].trim();
  const targetIsPrerelease = target.includes("-");
  // When the target is a plain version, OpenClaw normalizes away the host's
  // prerelease suffix before comparing.
  const comparable = targetIsPrerelease ? version : openclawReleaseBase(version);
  const cv = semver.valid(comparable) ?? semver.valid(semver.coerce(comparable) ?? "");
  const tv = semver.valid(target) ?? semver.valid(semver.coerce(target) ?? "");
  if (!cv || !tv) return false; // unparseable token (e.g. "||") -> false
  const cmp = semver.compare(cv, tv);
  switch (operator) {
    case ">=":
      return cmp >= 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case "<":
      return cmp < 0;
    default:
      return cmp === 0;
  }
}
function openclawSatisfiesRange(version: string, range: string): boolean {
  const tokens = range.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  return tokens.every((token) => openclawSatisfiesComparator(version, token));
}

test("the OpenClaw installer checker rejects a ||-joined range but accepts a >= floor (#1450)", () => {
  // Demonstrate the bug: a `||`-joined OR list fails OpenClaw's every()-based
  // checker as soon as it hits the first `||` token.
  const oldOrList = ">=2026.4.1 || 2026.6.1-beta.1 || 2026.6.6-alpha.1";
  assert.equal(
    openclawSatisfiesRange("2026.6.1", oldOrList),
    false,
    "regression: a ||-joined range must NOT pass OpenClaw's installer checker",
  );
  // The shipped floor accepts the stable host the bug reporter ran...
  assert.equal(openclawSatisfiesRange("2026.6.1", ">=2026.4.1"), true, "stable 2026.6.1 must pass");
  // ...prerelease hosts (suffix is stripped against the plain target)...
  assert.equal(openclawSatisfiesRange("2026.6.5-beta.2", ">=2026.4.1"), true, "prerelease host must pass");
  assert.equal(openclawSatisfiesRange("2026.5.3-1", ">=2026.4.1"), true, "numeric-correction host must pass");
  assert.equal(openclawSatisfiesRange("2026.4.1", ">=2026.4.1"), true, "floor host must pass");
  // ...and still rejects anything below the floor.
  assert.equal(openclawSatisfiesRange("2026.3.0", ">=2026.4.1"), false, "below-floor host must be rejected");
});

test("shipped compat.pluginApi is a single comparator (no ||) and passes the OpenClaw checker (#1450)", () => {
  for (const expectation of OPENCLAW_PACKAGE_EXPECTATIONS) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, expectation.packageJsonPath), "utf-8"));
    const range = pkg.openclaw?.compat?.pluginApi;
    assert.equal(typeof range, "string", `${expectation.packageJsonPath} compat.pluginApi must be a string`);
    assert.ok(
      !range.includes("||"),
      `${expectation.packageJsonPath} compat.pluginApi must not use || (OpenClaw treats it as AND): ${range}`,
    );
    for (const host of ["2026.6.1", "2026.6.5-beta.2", "2026.6.11-beta.1", "2026.4.1", "2026.5.3-1"]) {
      assert.equal(
        openclawSatisfiesRange(host, range),
        true,
        `${expectation.packageJsonPath} compat.pluginApi must accept OpenClaw ${host}`,
      );
    }
    // peer is intentionally decoupled (npm/node-semver vs OpenClaw's checker):
    // it keeps the prerelease-inclusive list and must NOT equal compat.pluginApi.
    const peer = pkg.peerDependencies?.openclaw;
    assert.notEqual(peer, range, "peerDependencies.openclaw is intentionally decoupled from compat.pluginApi");
    assert.equal(
      semver.satisfies("2026.6.11-beta.1", peer),
      true,
      "peerDependencies.openclaw must still accept prerelease hosts under node-semver",
    );
  }
});

test("root and package OpenClaw manifests stay byte-identical", () => {
  const root = JSON.stringify(readManifest("openclaw.plugin.json"));
  const packaged = JSON.stringify(
    readManifest("packages/plugin-openclaw/openclaw.plugin.json"),
  );

  assert.equal(
    root,
    packaged,
    "root openclaw.plugin.json must be synced from packages/plugin-openclaw/openclaw.plugin.json to prevent schema drift",
  );
});
test("all OpenClaw manifests expose contradiction localization schema and UI metadata (#2327)", () => {
  for (const manifestPath of OPENCLAW_MANIFEST_PATHS) {
    const manifest = readManifest(manifestPath) as {
      configSchema?: {
        properties?: Record<
          string,
          {
            default?: unknown;
            properties?: Record<string, { minimum?: unknown }>;
          }
        >;
      };
      uiHints?: Record<string, Record<string, unknown>>;
    };
    const schema = manifest.configSchema?.properties?.contradictionLocalization;
    assert.ok(schema, `${manifestPath} must declare contradictionLocalization`);
    assert.deepEqual(schema.default, {
      anchorEnabled: true,
      anchorCandidates: 5,
      searchCandidates: 5,
      maxCandidates: 8,
    });
    assert.equal(schema.properties?.anchorCandidates?.minimum, 0);
    const uiHint = manifest.uiHints?.contradictionLocalization;
    assert.equal(uiHint?.label, "Contradiction Localization");
    assert.match(String(uiHint?.help), /anchor/i);
  }
});

test("all OpenClaw manifests enforce parser-equivalent analysis preference bounds (#2931)", () => {
  for (const manifestPath of OPENCLAW_MANIFEST_PATHS) {
    const manifest = readManifest(manifestPath);
    const prefs =
      manifest.configSchema?.properties?.activity?.properties?.timeline?.properties?.analysis?.properties
        ?.preferences;
    assert.ok(prefs, `${manifestPath} must declare activity.timeline.analysis.preferences`);
    assert.equal(prefs.maxItems, 16, `${manifestPath} preferences schema must cap the array at 16 items`);
    assert.equal(
      prefs.items?.maxLength,
      200,
      `${manifestPath} preferences items must enforce the parser's 200-character limit`,
    );
    assert.equal(
      prefs.items?.pattern,
      "\\S",
      `${manifestPath} preferences items must reject blank entries like the parser`,
    );
  }
});

test("manifest preference bounds match what the config parser enforces (#2931)", () => {
  const sixteen = Array.from({ length: 16 }, (_, i) => `preference ${i + 1}`);
  const parsed = parseActivityConfig({ timeline: { analysis: { preferences: sixteen } } });
  assert.deepEqual(parsed.timeline.analysis.preferences, sixteen);
  assert.throws(
    () =>
      parseActivityConfig({
        timeline: { analysis: { preferences: [...sixteen, "one too many"] } },
      }),
    /at most 16/,
  );
  assert.throws(
    () => parseActivityConfig({ timeline: { analysis: { preferences: ["x".repeat(201)] } } }),
    /at most 200 characters/,
  );
  assert.throws(
    () => parseActivityConfig({ timeline: { analysis: { preferences: ["   "] } } }),
    /non-empty strings/,
  );
});

test("workspace build verifies manifest sync instead of silently rewriting root state", () => {
  const pkg = readRootPackageJson();
  const scripts = pkg.scripts ?? {};

  assert.equal(
    scripts["check:openclaw-plugin-sync"],
    "node scripts/check-openclaw-plugin-sync.mjs",
  );
  assert.match(
    scripts.build ?? "",
    /\bcheck:openclaw-plugin-sync\b/,
    "build should fail on manifest drift instead of rewriting the committed root manifest",
  );
  assert.doesNotMatch(
    scripts.build ?? "",
    /\bsync:openclaw-plugin\b/,
    "build must not silently regenerate the committed root manifest",
  );
});
