/**
 * `remnic security …` — standalone-CLI wiring (issue #1955).
 *
 * The plugin-runtime path registers the same surface in `@remnic/core`'s
 * `registerCli`; this module wires the standalone `remnic` binary so the
 * documented usage works from both entrypoints.
 */

import fs from "node:fs";
import {
  Orchestrator,
  parseConfig,
  resolveRemnicConfigRecord,
  runAuditMemoryCliCommand,
  formatAuditMemoryReport,
  auditScreenProfile,
  sweepUntrustedSourceMemories,
  healUntrustedSourceQuarantine,
  formatUntrustedSourceQuarantineReport,
} from "@remnic/core";
import { initCliLogger } from "./cli-logger.js";
import { resolveConfigPath } from "./config-path.js";

const SECURITY_USAGE =
  "Unknown security subcommand. Usage: remnic security <audit-memory|quarantine-untrusted|heal-untrusted-quarantine> [flags] [--json]";

/** Option tokens this command understands; none of them is a valid operand. */
const SECURITY_OPTION_TOKENS = new Set([
  "--since",
  "--quarantine",
  "--include-unknown",
  "--write",
  "--ids",
  "--json",
]);

/** True when `flag`'s operand is missing or is itself a recognized option token. */
function missingFlagOperand(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index < 0) return false;
  const value = args[index + 1];
  return value === undefined || SECURITY_OPTION_TOKENS.has(value);
}

export async function cmdSecurity(rest: string[]): Promise<void> {
  const action = rest[0] ?? "help";
  if (action !== "audit-memory" && action !== "quarantine-untrusted" && action !== "heal-untrusted-quarantine") {
    console.error(SECURITY_USAGE);
    process.exitCode = 1;
    return;
  }
  const args = rest.slice(1);
  const json = args.includes("--json");

  // Validate operands before booting the orchestrator: a missing value (or an
  // option token in operand position, e.g. `--ids --write`) fails fast.
  let ids: string[] | undefined;
  if (action === "audit-memory" && missingFlagOperand(args, "--since")) {
    console.error("--since requires a value");
    process.exitCode = 1;
    return;
  }
  if (action === "heal-untrusted-quarantine") {
    if (missingFlagOperand(args, "--ids")) {
      console.error("--ids requires a comma-separated value");
      process.exitCode = 1;
      return;
    }
    const idsFlag = args.indexOf("--ids");
    ids = idsFlag >= 0
      ? args[idsFlag + 1].split(",").map((id) => id.trim()).filter((id) => id.length > 0)
      : undefined;
    if (ids !== undefined && ids.length === 0) {
      console.error("--ids requires a comma-separated value");
      process.exitCode = 1;
      return;
    }
  }

  // Machine-readable runs keep info/debug lines off stdout (#3139).
  initCliLogger(json);
  const configPath = resolveConfigPath();
  const raw = fs.existsSync(configPath)
    ? JSON.parse(fs.readFileSync(configPath, "utf8"))
    : {};
  const config = parseConfig(resolveRemnicConfigRecord(raw));
  const orchestrator = new Orchestrator(config);
  await orchestrator.initialize();
  try {
    if (action === "audit-memory") {
      const sinceFlag = args.indexOf("--since");
      const report = await runAuditMemoryCliCommand({
        memoryDir: config.memoryDir,
        storage: orchestrator.storage,
        since: sinceFlag >= 0 ? args[sinceFlag + 1] : undefined,
        quarantine: args.includes("--quarantine"),
        // Same profile the live write path screens with, and the previous
        // `default` weighting when that path screens nothing (#3078).
        profile: auditScreenProfile(config),
      });
      console.log(json ? JSON.stringify(report, null, 2) : formatAuditMemoryReport(report));
      return;
    }
    if (action === "quarantine-untrusted") {
      const report = await sweepUntrustedSourceMemories({
        memoryDir: config.memoryDir,
        storage: orchestrator.storage,
        includeUnknownOrigins: args.includes("--include-unknown"),
        write: args.includes("--write"),
      });
      console.log(json ? JSON.stringify(report, null, 2) : formatUntrustedSourceQuarantineReport(report));
      return;
    }
    const report = await healUntrustedSourceQuarantine({
      memoryDir: config.memoryDir,
      storage: orchestrator.storage,
      memoryIds: ids,
      // Heal only restores rows the active recall fence still covers, so a
      // healed memory re-enters recall fenced — never promoted to trusted.
      recallFence: {
        enabled: config.originAuthorityEnabled,
        untrustedOrigins: config.untrustedOrigins,
      },
      write: args.includes("--write"),
    });
    console.log(
      json
        ? JSON.stringify(report, null, 2)
        : formatUntrustedSourceQuarantineReport(report, "heal"),
    );
  } finally {
    orchestrator.abortDeferredInit();
  }
}
