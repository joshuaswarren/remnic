import { z } from "zod";

import type { CliCommand } from "../cli.js";
import { backupMemoryDir, restoreEncryptedBackup } from "../transfer/backup.js";
import { expandTildePath } from "../utils/path.js";

const BackupOptionsSchema = z.object({
  outDir: z.string().default(""),
  retentionDays: z.coerce.string().default("0"),
  includeTranscripts: z.boolean().default(false),
  namespace: z.string().default(""),
  encrypt: z.boolean().default(false),
});

const RestoreOptionsSchema = z.object({
  from: z.string().default(""),
  targetDir: z.string().default(""),
  namespace: z.string().default(""),
  passphrase: z.string().optional(),
});

export interface BackupCommandDeps {
  getPluginVersion(): Promise<string>;
  resolveMemoryDir(namespace: string): Promise<string>;
}

export function registerBackupCommands(cmd: CliCommand, deps: BackupCommandDeps): void {
  cmd
    .command("backup")
    .description("Create a timestamped backup of the Remnic memory directory")
    .option("--out-dir <dir>", "Backup root directory")
    .option("--retention-days <n>", "Delete backups older than N days", "0")
    .option("--include-transcripts", "Include transcripts (default false)")
    .option("--namespace <ns>", "Namespace to back up (v3.0+, default: config defaultNamespace)", "")
    .option("--encrypt", "Encrypt the backup archive with the secure-store master key (must be unlocked)")
    .action(async (...args) => {
      const { outDir, includeTranscripts, namespace, encrypt, ...options } = BackupOptionsSchema.parse(args[0] ?? {});
      const retentionDays = Number.parseInt(options.retentionDays, 10);
      if (!outDir) {
        console.log("Missing --out-dir. Example: openclaw engram backup --out-dir /tmp/engram-backups");
        return;
      }
      const outPath = await backupMemoryDir({
        memoryDir: await deps.resolveMemoryDir(namespace),
        outDir,
        retentionDays: Number.isFinite(retentionDays) ? retentionDays : undefined,
        includeTranscripts,
        pluginVersion: await deps.getPluginVersion(),
        encrypt,
      });
      console.log(`${encrypt ? "Encrypted backup" : "Backup"}: ${outPath}`);
      console.log("OK");
    });

  cmd
    .command("backup-restore")
    .description("Restore an encrypted backup into an empty directory, after checking every file's checksum")
    .option("--from <file>", "Encrypted backup file (.backup.json.gz.enc), under its original name")
    .option("--target-dir <dir>", "Directory to restore into; must be empty or not exist yet (Windows: must not exist)")
    .option("--namespace <ns>", "Namespace whose unlocked secure-store opens the backup", "")
    .option("--passphrase <passphrase>", "Original secure-store passphrase, when the secure-store is not unlocked")
    .action(async (...args) => {
      const { from, targetDir, namespace, passphrase } = RestoreOptionsSchema.parse(args[0] ?? {});
      if (!from || !targetDir) {
        throw new Error("backup-restore requires --from <file> and --target-dir <dir>");
      }
      const result = await restoreEncryptedBackup({
        archivePath: expandTildePath(from),
        targetDir: expandTildePath(targetDir),
        memoryDir: await deps.resolveMemoryDir(namespace),
        passphrase,
      });
      console.log(`Restored: ${result.restored.length} file(s) to ${result.targetDir}`);
      if (result.possiblyDamaged.length > 0) {
        console.error(
          "This backup was made by an older version that damaged files that are not UTF-8 text. " +
            "These files are possibly damaged:"
        );
        for (const file of result.possiblyDamaged) console.error(`  ${file}`);
        process.exitCode = 1;
        return;
      }
      console.log("OK");
    });
}
