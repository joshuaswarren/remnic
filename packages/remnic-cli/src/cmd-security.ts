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

/** Indexes of every occurrence of `flag` in `args`. */
function flagIndexes(args: string[], flag: string): number[] {
  const indexes: number[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag) indexes.push(index);
  }
  return indexes;
}

/** True when `flag`'s operand is missing or is itself a recognized option token. */
function missingFlagOperand(args: string[], flag: string): boolean {
  return flagIndexes(args, flag).some((index) => {
    const value = args[index + 1];
    return value === undefined || SECURITY_OPTION_TOKENS.has(value);
  });
}

/** True when `flag` is repeated; the command resolves a flag's operand only once. */
function repeatedFlag(args: string[], flag: string): boolean {
  return flagIndexes(args, flag).length > 1;
}

export async function cmdSecurity(rest: string[]): Promise<void> {
  const action = rest[0] ?? "help";
  if (action !== "audit-memory" && action !== "quarantine-untrusted" && action !== "heal-untrusted-quarantine") {
    console.error(SECURITY_USAGE);
    process.exitCode = 1;
    return;
  }
  // `--ids=connector-row` and `--ids connector-row` parse alike: split each `--flag=value`
  // token so the operand checks see the two-token form.
  const args = rest.slice(1).flatMap((token) => {
    if (!token.startsWith("--")) return [token];
    const equalsAt = token.indexOf("=");
    return equalsAt <= 2 ? [token] : [token.slice(0, equalsAt), token.slice(equalsAt + 1)];
  });
  const json = args.includes("--json");
  // Without this, `--ids=connector-row` slipped past `flagIndexes`, left `ids` undefined
  // and healed every quarantined row; a typo'd option is rejected the same way.
  const allowedOptions: readonly string[] =
    action === "audit-memory" ? ["--since", "--quarantine", "--json"]
    : action === "quarantine-untrusted" ? ["--write", "--include-unknown", "--json"]
    : ["--write", "--ids", "--json"];
  const unknownOption = args.find(
    (token) => token.startsWith("--") && !allowedOptions.includes(token),
  );
  if (unknownOption !== undefined) {
    console.error(`Unknown option for ${action}: ${unknownOption}`);
    process.exitCode = 1;
    return;
  }

  // Validate operands before booting the orchestrator: a missing value (or an
  // option token in operand position, e.g. `--ids --write`) fails fast.
  let ids: string[] | undefined;
  if (action === "audit-memory") {
    if (repeatedFlag(args, "--since")) {
      console.error("--since may be given only once");
      process.exitCode = 1;
      return;
    }
    if (missingFlagOperand(args, "--since")) {
      console.error("--since requires a value");
      process.exitCode = 1;
      return;
    }
  }
  if (action === "heal-untrusted-quarantine") {
    if (repeatedFlag(args, "--ids")) {
      console.error("--ids may be given only once");
      process.exitCode = 1;
      return;
    }
    if (missingFlagOperand(args, "--ids")) {
      console.error("--ids requires a comma-separated value");
      process.exitCode = 1;
      return;
    }
    const idsFlag = flagIndexes(args, "--ids")[0] ?? -1;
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
  const configRecord = resolveRemnicConfigRecord(raw);
  const config = parseConfig(configRecord);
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
      // Share the operator's origin list with the sweep when they authored
      // one (config key or REMNIC/ENGRAM_UNTRUSTED_ORIGINS). Without an
      // authored list the derived recall-fence default adds `unknown` and
      // drops `connector:*`, which would sweep legacy unknown rows without
      // --include-unknown and stop matching connector rows — so fall back to
      // the sweep's own documented default set.
      const authoredOrigins =
        (configRecord.untrustedOrigins !== undefined && configRecord.untrustedOrigins !== null)
        || Boolean(process.env.REMNIC_UNTRUSTED_ORIGINS || process.env.ENGRAM_UNTRUSTED_ORIGINS);
      const report = await sweepUntrustedSourceMemories({
        memoryDir: config.memoryDir,
        storage: orchestrator.storage,
        untrustedOrigins: authoredOrigins ? config.untrustedOrigins : undefined,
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
