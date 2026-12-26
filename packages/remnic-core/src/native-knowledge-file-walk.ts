import path from "node:path";
import { lstat, readdir, stat } from "node:fs/promises";
// Share the process-wide compiled-glob cache (#4206) with every native-knowledge caller.
import { compileGlobs, matchesCompiledGlobs } from "./native-knowledge-globs.js";
export { compileGlobs, matchesCompiledGlobs };

function toPosixRelative(rootDir: string, filePath: string): string {
  return path.relative(rootDir, filePath).split(path.sep).join("/");
}

interface WorkspaceFileRevision {
  stamp: string;
  mtimeMs: number;
}

/** Identify the content and metadata stored together in a workspace snapshot. */
export async function readWorkspaceFileRevision(filePath: string): Promise<WorkspaceFileRevision | null> {
  const info = await lstat(filePath, { bigint: true }).catch(() => null);
  if (!info?.isFile()) return null;
  return {
    stamp: `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`,
    mtimeMs: Number(info.mtimeNs) / 1_000_000,
  };
}

export function isSubtreeExcludePattern(pattern: string): boolean {
  return pattern.endsWith("**") || (!pattern.includes("*") && !pattern.includes("?") && !pattern.includes("/"));
}

export async function listMarkdownFiles(rootDir: string, pruneGlobs?: readonly RegExp[]): Promise<string[] | null> {
  const results: string[] = [];
  const prunes = pruneGlobs ?? [];
  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        // Prune excluded trees during the walk (issue #4193): a directory
        // that an exclude glob matches is never descended into, so a large
        // dependency tree cannot enter the listing at all. Only anchored
        // patterns (matching a directory segment path) prune; patterns with
        // a basename suffix (like **/*.log) are file-level and must not
        // hide same-named directories, so they are ignored here.
        const relDir = toPosixRelative(rootDir, fullPath);
        if (prunes.length > 0 && matchesCompiledGlobs(`${relDir}/`, prunes)) continue;
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      results.push(toPosixRelative(rootDir, fullPath));
    }
  }
  const rootInfo = await stat(rootDir).catch(() => null);
  if (!rootInfo?.isDirectory()) return null;
  await walk(rootDir);
  return results.sort();
}

export function resolveFileCandidates(options: {
  listedFiles: string[];
  bootstrapFiles: string[];
  handoffGlobs: string[];
  dailySummaryGlobs: string[];
  automationNoteGlobs: string[];
  workspaceDocGlobs: string[];
  excludes: readonly RegExp[];
}): Array<{
  sourcePath: string;
  sourceKind: "bootstrap_doc" | "handoff" | "daily_summary" | "automation_note" | "workspace_doc";
}> {
  const out = new Map<string, "bootstrap_doc" | "handoff" | "daily_summary" | "automation_note" | "workspace_doc">();
  const handoff = compileGlobs(options.handoffGlobs);
  const dailySummary = compileGlobs(options.dailySummaryGlobs);
  const automation = compileGlobs(options.automationNoteGlobs);
  const workspaceDocs = compileGlobs(options.workspaceDocGlobs);
  const listedFiles = new Set(options.listedFiles.map((value) => value.replace(/\\/g, "/")));

  for (const file of options.bootstrapFiles.map((value) => value.replace(/\\/g, "/"))) {
    if (listedFiles.has(file) && !matchesCompiledGlobs(file, options.excludes)) out.set(file, "bootstrap_doc");
  }

  for (const sourcePath of listedFiles) {
    if (matchesCompiledGlobs(sourcePath, options.excludes)) continue;
    if (out.has(sourcePath)) continue;
    if (matchesCompiledGlobs(sourcePath, handoff)) {
      out.set(sourcePath, "handoff");
      continue;
    }
    if (matchesCompiledGlobs(sourcePath, dailySummary)) {
      out.set(sourcePath, "daily_summary");
      continue;
    }
    if (matchesCompiledGlobs(sourcePath, automation)) {
      out.set(sourcePath, "automation_note");
      continue;
    }
    if (matchesCompiledGlobs(sourcePath, workspaceDocs)) {
      out.set(sourcePath, "workspace_doc");
    }
  }

  return [...out.entries()]
    .map(([sourcePath, sourceKind]) => ({ sourcePath, sourceKind }))
    .sort((left, right) => left.sourcePath.localeCompare(right.sourcePath));
}
