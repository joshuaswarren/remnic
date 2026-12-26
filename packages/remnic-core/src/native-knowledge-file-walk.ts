import path from "node:path";
import { readdir, stat } from "node:fs/promises";

function toPosixRelative(rootDir: string, filePath: string): string {
  return path.relative(rootDir, filePath).split(path.sep).join("/");
}

function globToRegExp(glob: string): RegExp {
  let regex = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    const next = glob[index + 1];
    if (char === "*") {
      if (next === "*") {
        if (glob[index + 2] === "/") {
          regex += "(?:.*/)?";
          index += 2;
        } else {
          regex += ".*";
          index += 1;
        }
      } else {
        regex += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      regex += ".";
      continue;
    }
    if (char === "/") {
      regex += "/";
      continue;
    }
    regex += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  regex += "$";
  return new RegExp(regex);
}

export function compileGlobs(patterns: string[]): RegExp[] {
  return patterns.map((pattern) => globToRegExp(pattern));
}

export function matchesCompiledGlobs(notePath: string, patterns: RegExp[]): boolean {
  if (patterns.length === 0) return false;
  return patterns.some((pattern) => pattern.test(notePath));
}

export async function listMarkdownFiles(rootDir: string, pruneGlobs?: RegExp[]): Promise<string[] | null> {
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
  excludes: RegExp[];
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
