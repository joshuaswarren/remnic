import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(rel) {
  return readFileSync(path.join(repoRoot, rel), "utf8");
}

// Issue #2781: fleet hosts have no global `pnpm`. Every repo spawn of pnpm
// must route through scripts/pnpm.mjs (the wrapper that resolves the pinned
// pnpm without a global install) instead of a bare `pnpm` command.
const BARE_PNPM_SPAWN = /spawnSync\(\s*["']pnpm["']/;

test("check-test-types.mjs spawns pnpm through scripts/pnpm.mjs wrapper", () => {
  const source = read("scripts/check-test-types.mjs");
  assert.doesNotMatch(
    source,
    BARE_PNPM_SPAWN,
    "scripts/check-test-types.mjs must not spawn bare `pnpm` (ENOENT on hosts without a global install)",
  );
  assert.match(source, /pnpm\.mjs/, "expected the tsc spawn to route through scripts/pnpm.mjs");
});

test(
  "the test runner's package build works on a host with no global pnpm",
  { skip: process.platform === "win32" },
  () => {
    const bin = mkdtempSync(path.join(tmpdir(), "no-pnpm-"));
    try {
      // PATH holds only bash and a stand-in npm that records its arguments.
      const bash = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
      symlinkSync(bash, path.join(bin, "bash"));
      const calls = path.join(bin, "calls");
      writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho "$@" > "${calls}"\n`, { mode: 0o755 });

      const helper = JSON.stringify(path.join(repoRoot, "scripts", "build-staleness.mjs"));
      const script = `import { runPnpm } from ${helper}; runPnpm(process.cwd(), ["--filter", "@remnic/bench", "build"]);`;
      const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, PATH: bin },
      });

      assert.equal(result.status, 0, result.stderr);
      assert.match(readFileSync(calls, "utf8"), /^exec --yes pnpm@[\d.]+ -- --filter @remnic\/bench build\n$/);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  },
);

test("no root test launches a bare pnpm", () => {
  const bareLaunch = /spawnSync\(\s*(process\.platform === "win32" \? "pnpm\.cmd" : )?"pnpm"/;
  const offenders = readdirSync(path.join(repoRoot, "tests"))
    .filter((name) => /\.test\.(ts|mjs)$/.test(name))
    .filter((name) => bareLaunch.test(read(path.join("tests", name))));
  assert.deepEqual(offenders, []);
});

test("connector-weclone cli.test.ts builds through scripts/pnpm.mjs wrapper", () => {
  const source = read(path.join("packages", "connector-weclone", "src", "cli.test.ts"));
  assert.doesNotMatch(source, BARE_PNPM_SPAWN);
  assert.match(source, /pnpm\.mjs/);
});

test("remnic-server-package-surface.test.ts builds through scripts/pnpm.mjs wrapper", () => {
  const source = read(path.join("tests", "remnic-server-package-surface.test.ts"));
  assert.doesNotMatch(source, BARE_PNPM_SPAWN);
  assert.match(source, /pnpm\.mjs/);
});

test("pr-preflight.sh resolves pnpm through scripts/pnpm.mjs", () => {
  const source = read(path.join("scripts", "pr-preflight.sh"));
  assert.match(
    source,
    /pnpm\(\)\s*\{[^}]*pnpm\.mjs/,
    "expected a pnpm() shell function routing through scripts/pnpm.mjs",
  );
  // The function is found by command lookup, so `run pnpm ...` and bare
  // `pnpm ...` call sites both route through it. Only an explicit bypass
  // (`command pnpm`, backslash-escaped) would escape the wrapper.
  assert.doesNotMatch(source, /command +pnpm|\{ \\pnpm /);
});
