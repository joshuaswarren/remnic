import path from "node:path";
import { lstat, readdir, stat } from "node:fs/promises";
import type { NativeKnowledgeOpenClawWorkspaceConfig } from "./native-knowledge-workspace-config.js";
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

function isSubtreeExcludePattern(pattern: string): boolean {
  return pattern.endsWith("**") || (!pattern.includes("*") && !pattern.includes("?") && !pattern.includes("/"));
}

function workspaceDirectoryFilter(adapter: NativeKnowledgeOpenClawWorkspaceConfig) {
  const excludes = compileGlobs(adapter.excludeGlobs.filter(isSubtreeExcludePattern));
  const files = adapter.bootstrapFiles.map((file) => file.replace(/\\/g, "/"));
  const prefixes: string[] = [];
  for (const glob of [
    ...adapter.handoffGlobs,
    ...adapter.dailySummaryGlobs,
    ...adapter.automationNoteGlobs,
    ...adapter.workspaceDocGlobs,
  ]) {
    const wildcard = glob.search(/[?*]/);
    if (wildcard < 0) files.push(glob);
    else prefixes.push(glob.slice(0, wildcard));
  }

  // Globs are anchored at the workspace root. Before the first wildcard the
  // path is literal; after it, leave all matching to resolveFileCandidates.
  // A leading wildcard (including the default **/) permits every subtree.
  const unrestricted = prefixes.includes("");
  return (relativeDir: string) => {
    if (matchesCompiledGlobs(`${relativeDir}/`, excludes)) return false;
    if (unrestricted) return true;
    const dir = `${relativeDir.replace(/\\/g, "/")}/`;
    return files.some((file) => file.startsWith(dir))
      || prefixes.some((prefix) => prefix.startsWith(dir) || dir.startsWith(prefix));
  };
}

export async function listMarkdownFiles(rootDir: string, workspace?: NativeKnowledgeOpenClawWorkspaceConfig): Promise<string[] | null> {
  const results: string[] = [];
  const shouldDescend = workspace && workspaceDirectoryFilter(workspace);
  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const fullPath = path.join(currentDir, entry.name);
        if (shouldDescend && !shouldDescend(toPosixRelative(rootDir, fullPath))) continue;
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        results.push(toPosixRelative(rootDir, path.join(currentDir, entry.name)));
      }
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
