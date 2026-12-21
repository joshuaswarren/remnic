/**
 * Security command group extracted from cli.ts (#1955).
 *
 * Behaviour is identical to the inline registration it replaces.
 */

import { resolveSecurityCapabilities } from "../capabilities.js";
import type { CliCommand } from "../cli.js";
import { runAuditMemoryCliCommand } from "../cli.js";
import type { Orchestrator } from "../orchestrator.js";
import { auditScreenProfile } from "./audit-memory.js";
import { formatAuditMemoryReport } from "./audit-memory.js";
import {
  formatUntrustedSourceQuarantineReport,
  healUntrustedSourceQuarantine,
  sweepUntrustedSourceMemories,
} from "./untrusted-source-quarantine.js";

interface QuarantineUntrustedCliOptions {
  write?: boolean;
  includeUnknown?: boolean;
  json?: boolean;
}

interface HealUntrustedCliOptions {
  write?: boolean;
  ids?: string;
  json?: boolean;
}

export function registerSecurityCommands(
  cmd: CliCommand,
  orchestrator: Orchestrator,
): void {
  const securityCmd = cmd
    .command("security")
    .description("Memory security audit and hardening workflows");

  securityCmd
    .command("audit-memory")
    .description("Audit the memory store for injection signatures, write bursts, and authority escalation")
    .option("--since <date>", "Only scan memories created or updated on or after this ISO date")
    .option("--quarantine", "Move flagged active memories to pending_review")
    .option("--json", "Emit machine-readable JSON only")
    .action(async (...args: unknown[]) => {
      const options = (args[0] ?? {}) as Record<string, unknown>;
      const report = await runAuditMemoryCliCommand({
        memoryDir: orchestrator.config.memoryDir,
        storage: orchestrator.storage,
        since: typeof options.since === "string" && options.since.trim().length > 0
          ? options.since.trim()
          : undefined,
        quarantine: options.quarantine === true,
        // Screen with the profile live ingestion uses, or a memory this
        // deployment would quarantine on write stays active once stored
        // (#3078). A deployment with the screen DISABLED keeps the previous
        // `default` weighting: the sweep must not be stricter than the
        // write path the operator configured.
        profile: auditScreenProfile(orchestrator.config),
      });
      if (options.json === true) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(formatAuditMemoryReport(report));
    });

  securityCmd
    .command("quarantine-untrusted")
    .description("Quarantine active memories ingested from untrusted external sources (import:*, connector:*, tool_output)")
    .option("--write", "Apply the quarantine (default is a dry-run report)")
    .option("--include-unknown", "Also quarantine memories with unknown/absent provenance")
    .option("--json", "Emit machine-readable JSON only")
    .action(async (...args: unknown[]) => {
      // SAFETY: commander invokes the action with the parsed options object
      // as args[0]; the declared option fields are validated before use below.
      const options = (args[0] ?? {}) as QuarantineUntrustedCliOptions;
      // Forward the operator's origin list when they authored one (config key
      // or REMNIC/ENGRAM_UNTRUSTED_ORIGINS), matching cmd-security.ts. Without
      // an authored list the derived recall default would sweep legacy
      // unknown rows and stop matching connector:* rows, so let the sweep use
      // its own documented default set instead.
      const report = await sweepUntrustedSourceMemories({
        memoryDir: orchestrator.config.memoryDir,
        storage: orchestrator.storage,
        untrustedOrigins: orchestrator.config.untrustedOriginsAuthored === true
          ? orchestrator.config.untrustedOrigins
          : undefined,
        includeUnknownOrigins: options.includeUnknown === true,
        write: options.write === true,
      });
      if (options.json === true) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(formatUntrustedSourceQuarantineReport(report));
    });

  securityCmd
    .command("heal-untrusted-quarantine")
    .description("Restore active status on memories quarantined by `security quarantine-untrusted`")
    .option("--write", "Apply the heal (default is a dry-run report)")
    .option("--ids <ids>", "Comma-separated memory IDs to heal (default: all sweep-tagged rows)")
    .option("--json", "Emit machine-readable JSON only")
    .action(async (...args: unknown[]) => {
      // SAFETY: commander invokes the action with the parsed options object
      // as args[0]; the declared option fields are validated before use below.
      const options = (args[0] ?? {}) as HealUntrustedCliOptions;
      const ids = options.ids === undefined
        ? undefined
        : options.ids.split(",").map((id) => id.trim()).filter((id) => id.length > 0);
      const report = await healUntrustedSourceQuarantine({
        memoryDir: orchestrator.config.memoryDir,
        storage: orchestrator.storage,
        memoryIds: ids,
        // Heal only restores rows the active recall fence still covers, so a
        // healed memory re-enters recall fenced — never promoted to trusted.
        recallFence: {
          enabled: resolveSecurityCapabilities(orchestrator.config).originAuthority,
          untrustedOrigins: orchestrator.config.untrustedOrigins,
        },
        write: options.write === true,
      });
      if (options.json === true) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(formatUntrustedSourceQuarantineReport(report, "heal"));
    });
}
