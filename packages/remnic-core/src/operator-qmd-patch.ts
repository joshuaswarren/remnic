/**
 * QMD patched-build probes for the operator surfaces — extracted from
 * operator-toolkit.ts so the surface file stays under its structural
 * ceiling. Both helpers lazy-import qmd-patched-build.ts so startup does
 * not pay for the patch machinery, and both are advisory: a probe failure
 * must never fail setup or doctor.
 */

import type { OperatorDoctorCheck } from "./operator-doctor-types.js";

export interface QmdPatchProbeSummary {
  version: string | null;
  patched: boolean | null;
}

/** Setup-report probe: null when qmd is absent or the probe fails. */
export async function probeQmdPatchedBuildSummary(qmdPath?: string): Promise<QmdPatchProbeSummary | null> {
  try {
    const { probeQmdInstall } = await import("./qmd-patched-build.js");
    const probe = await probeQmdInstall({ qmdPath });
    if (!probe.binaryPath) return null;
    return { version: probe.version, patched: probe.patched };
  } catch {
    return null;
  }
}

/** Doctor check: null when qmd is disabled/unavailable or absent. */
export async function buildQmdPatchedBuildCheck(
  enabled: boolean,
  qmdPath?: string,
): Promise<OperatorDoctorCheck | null> {
  if (!enabled) return null;
  try {
    const { probeQmdInstall } = await import("./qmd-patched-build.js");
    const probe = await probeQmdInstall({ qmdPath });
    if (!probe.binaryPath) return null;
    const patched = probe.patched;
    return {
      key: "qmd_patched_build",
      status: patched === true ? "ok" : "warn",
      summary:
        patched === true
          ? `QMD ${probe.version ?? ""} carries the Remnic patches.`.replace("  ", " ")
          : patched === false
            ? `QMD ${probe.version ?? "unknown"} is a stock npm build and lacks the Remnic patches.`
            : `QMD ${probe.version ?? "unknown"} patch markers could not be verified.`,
      remediation:
        patched === true
          ? undefined
          : "Run `openclaw engram qmd upgrade` (`--dry-run` to preview) to build, install and verify the pinned patched QMD — idempotent, rolls back on failure — or follow docs/qmd-2.9.0.md.",
      details: {
        version: probe.version,
        binaryPath: probe.binaryPath,
        packageDir: probe.packageDir,
        markers: probe.markers,
        patched: probe.patched,
      },
    };
  } catch {
    return null;
  }
}
