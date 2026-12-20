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
  initLogger,
  resolveRemnicConfigRecord,
  runAuditMemoryCliCommand,
  formatAuditMemoryReport,
  auditScreenProfile,
  sweepUntrustedSourceMemories,
  healUntrustedSourceQuarantine,
  formatUntrustedSourceQuarantineReport,
} from "@remnic/core";
import { resolveConfigPath } from "./config-path.js";

const SECURITY_USAGE =
  "Unknown security subcommand. Usage: remnic security <audit-memory|quarantine-untrusted|heal-untrusted-quarantine> [flags] [--json]";

export async function cmdSecurity(rest: string[]): Promise<void> {
  const action = rest[0] ?? "help";
  if (action !== "audit-memory" && action !== "quarantine-untrusted" && action !== "heal-untrusted-quarantine") {
    console.error(SECURITY_USAGE);
    process.exitCode = 1;
    return;
  }
  initLogger();
  const configPath = resolveConfigPath();
  const raw = fs.existsSync(configPath)
    ? JSON.parse(fs.readFileSync(configPath, "utf8"))
    : {};
  const config = parseConfig(resolveRemnicConfigRecord(raw));
  const orchestrator = new Orchestrator(config);
  await orchestrator.initialize();
  try {
    const args = rest.slice(1);
    const json = args.includes("--json");
    if (action === "audit-memory") {
      const sinceFlag = args.indexOf("--since");
      if (sinceFlag >= 0 && !args[sinceFlag + 1]) {
        console.error("--since requires a value");
        process.exitCode = 1;
        return;
      }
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
    const idsFlag = args.indexOf("--ids");
    if (idsFlag >= 0 && !args[idsFlag + 1]) {
      console.error("--ids requires a comma-separated value");
      process.exitCode = 1;
      return;
    }
    const ids = idsFlag >= 0
      ? args[idsFlag + 1].split(",").map((id) => id.trim()).filter((id) => id.length > 0)
      : undefined;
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
