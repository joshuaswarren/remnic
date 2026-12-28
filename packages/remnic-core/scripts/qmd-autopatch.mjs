#!/usr/bin/env node
// QMD patched-build autopatcher (Remnic #15514).
//
// Runs on postinstall. Probes the `qmd` binary on PATH; when it is missing or
// already carries the Remnic patch markers this exits immediately. When the
// installed build is stock (any version Remnic supports needs the patches),
// it builds the pinned upstream tag plus the shipped patches/*.patch files and
// installs the result globally — the same path `openclaw engram qmd patch`
// uses. Idempotent and best-effort: this script never fails the install.
//
// Opt out with REMNIC_QMD_AUTOPATCH=0. Skipped entirely under CI.

const DIST_MODULE = new URL("../dist/qmd-patched-build.js", import.meta.url);

async function main() {
  if (process.env.REMNIC_QMD_AUTOPATCH === "0") return;
  if (process.env.CI) return;

  let mod;
  try {
    mod = await import(DIST_MODULE.href);
  } catch {
    // Source checkout before `npm run build` — nothing to run yet.
    return;
  }

  const { probeQmdInstall, ensureQmdPatchedBuild, cleanupQmdPatchWorkDir } = mod;
  // Older dist builds predate this module — missing exports mean nothing to do.
  if (
    probeQmdInstall === undefined ||
    ensureQmdPatchedBuild === undefined ||
    cleanupQmdPatchWorkDir === undefined
  ) {
    return;
  }

  try {
    const probe = await probeQmdInstall({});
    if (!probe.binaryPath) return; // qmd not installed — nothing to patch
    if (probe.patched === true) return; // already patched — idempotent no-op

    console.log(
      `[remnic] qmd ${probe.version ?? "unknown"} is a stock build; applying Remnic patches (docs/qmd-2.9.0.md)...`,
    );
    const result = await ensureQmdPatchedBuild({
      log: (message) => console.log(`[remnic] ${message}`),
    });
    await cleanupQmdPatchWorkDir(result.workDir);
    if (result.ok) {
      console.log(`[remnic] ${result.message}`);
    } else {
      console.warn(
        `[remnic] qmd autopatch did not complete: ${result.message} — run \`openclaw engram qmd upgrade\` later or see docs/qmd-2.9.0.md`,
      );
    }
  } catch (err) {
    console.warn(
      `[remnic] qmd autopatch skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

main().then(
  () => process.exit(0),
  () => process.exit(0),
);
