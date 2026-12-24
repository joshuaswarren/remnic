// GENERATED FILE — do not edit.
// Source: packages/remnic-core/src/corpus-scan-worker.entry.ts
// Regenerate: npm run sync:corpus-scan-worker


// packages/remnic-core/src/corpus-scan-worker.entry.ts
import { parentPort } from "node:worker_threads";

// packages/remnic-core/src/abort-error.ts
function abortError(message) {
  const err = new Error(message);
  Object.defineProperty(err, "name", { value: "AbortError" });
  return err;
}

// packages/remnic-core/src/corpus-scan.ts
import { createHash } from "node:crypto";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

// packages/remnic-core/src/utils/errno.ts
function isErrnoCode(error, code) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

// packages/remnic-core/src/utils/macos-replication-junk.ts
function isMacOsReplicationJunkBasename(basename) {
  return basename === ".DS_Store" || basename.startsWith("._");
}

// packages/remnic-core/src/corpus-scan.ts
function isPropagatableReadError(error) {
  return error.code !== void 0 && error.code !== "ENOENT";
}
async function collectContainedMarkdownPaths(options) {
  const { baseDir, startDirs, propagateReadErrors = false, checkCancelled, window } = options;
  const filePaths = [];
  try {
    await realpath(baseDir);
  } catch (error) {
    const failure = error;
    if (propagateReadErrors && isPropagatableReadError(failure)) throw error;
    return filePaths;
  }
  const readContainedDir = async (dir) => {
    const contained = { files: [], subdirs: [] };
    checkCancelled?.();
    let dirStat;
    try {
      dirStat = await lstat(dir);
    } catch (error) {
      const failure = error;
      if (propagateReadErrors && isPropagatableReadError(failure)) throw error;
      return contained;
    }
    if (dirStat.isSymbolicLink()) return contained;
    if (!dirStat.isDirectory()) {
      if (propagateReadErrors) {
        throw new Error(`corpus scan: expected a directory but found a non-directory at ${dir}`);
      }
      return contained;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      const failure = error;
      if (propagateReadErrors && isPropagatableReadError(failure)) throw error;
      return contained;
    }
    for (const entry of entries) {
      checkCancelled?.();
      if (entry.isSymbolicLink()) continue;
      if (isMacOsReplicationJunkBasename(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        contained.subdirs.push(fullPath);
      } else if (entry.name.endsWith(".md")) {
        contained.files.push(fullPath);
      }
    }
    return contained;
  };
  if (window && !propagateReadErrors && startDirs.includes(window.correctionsDir) && !pathOrderIgnoresSeparators) {
    const storeDir = path.dirname(window.correctionsDir);
    const others = startDirs.filter((dir) => dir !== window.correctionsDir);
    for (const dirs of [[window.correctionsDir], others]) {
      const candidates = [];
      for (const dir of dirs) await collectNewestInCategory(dir, storeDir, window.limit, readContainedDir, candidates);
      for (const file of newestMemories(candidates, storeDir, window.limit)) filePaths.push(file);
    }
  } else {
    for (const dir of startDirs) {
      await collectAllPaths(dir, readContainedDir, filePaths);
    }
  }
  checkCancelled?.();
  return filePaths;
}
async function collectAllPaths(dir, readDir, into) {
  const { files, subdirs } = await readDir(dir);
  for (const file of files) into.push(file);
  for (const subdir of subdirs) {
    await collectAllPaths(subdir, readDir, into);
  }
}
var DAY_DIR = /^\d{4}-\d{2}-\d{2}$/;
var CREATED_IN_NAME = /^[a-z_]+-(\d{13})-/;
function datePath(filePath, storeDir) {
  const dayStart = filePath.indexOf(path.sep, storeDir.length + 1) + 1;
  const day = filePath.slice(dayStart, filePath.indexOf(path.sep, dayStart));
  if (dayStart === 0 || !DAY_DIR.test(day)) return { path: filePath, day: "", createdMs: 0 };
  const created = CREATED_IN_NAME.exec(path.basename(filePath));
  return { path: filePath, day, createdMs: created ? Number(created[1]) : 0 };
}
function newestFirst(left, right) {
  if (left.day !== right.day) return left.day > right.day ? -1 : 1;
  return right.createdMs - left.createdMs || right.path.localeCompare(left.path);
}
function newestMemories(filePaths, storeDir, limit = Number.POSITIVE_INFINITY) {
  let kept = [];
  let last;
  for (const filePath of filePaths) {
    const memory = datePath(filePath, storeDir);
    if (last !== void 0 && newestFirst(memory, last) > 0) continue;
    kept.push(memory);
    if (kept.length >= limit * 2) {
      kept = kept.sort(newestFirst).slice(0, limit);
      last = kept[limit - 1];
    }
  }
  return kept.sort(newestFirst).slice(0, limit).map((memory) => memory.path);
}
async function collectNewestInCategory(categoryDir, storeDir, limit, readDir, into) {
  const { files, subdirs } = await readDir(categoryDir);
  const isDay = (dir) => DAY_DIR.test(path.basename(dir));
  const found = [];
  for (const day of subdirs.filter(isDay).sort().reverse()) {
    if (found.length >= limit) break;
    await collectAllPaths(day, readDir, found);
  }
  if (found.length < limit) {
    const undated = { files, subdirs: subdirs.filter((dir) => !isDay(dir)) };
    for (const file of await collectNewestPaths(undated, limit - found.length, readDir)) found.push(file);
  }
  for (const file of newestMemories(found, storeDir, limit)) into.push(file);
}
var letterOrder = new Intl.Collator(void 0, { sensitivity: "base" });
var pathOrderIgnoresSeparators = letterOrder.resolvedOptions().ignorePunctuation;
async function collectNewestPaths(root, limit, readDir) {
  const entries = [
    ...root.files.map((file) => ({ key: file, dir: void 0 })),
    ...root.subdirs.map((dir) => ({ key: `${dir}${path.sep}`, dir }))
  ].sort((left, right) => right.key.localeCompare(left.key));
  const newest = [];
  for (let start = 0; start < entries.length && newest.length < limit; ) {
    let end = start + 1;
    while (end < entries.length && letterOrder.compare(entries[start].key, entries[end].key) === 0) end += 1;
    const group = [];
    for (const { key, dir } of entries.slice(start, end)) {
      if (dir === void 0) {
        group.push(key);
        continue;
      }
      for (const file of await collectNewestPaths(await readDir(dir), limit - newest.length, readDir)) group.push(file);
    }
    if (end - start > 1) group.sort((left, right) => right.localeCompare(left));
    for (const file of group) newest.push(file);
    start = end;
  }
  return newest.slice(0, limit);
}
async function fingerprintEntityEntries(entitiesDir) {
  let names;
  try {
    names = (await readdir(entitiesDir)).filter((name) => path.extname(name) === ".md" && !isMacOsReplicationJunkBasename(name)).sort();
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return "missing";
    throw error;
  }
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(`${name.length}:${name}:`);
    try {
      const entry = await lstat(path.join(entitiesDir, name), { bigint: true });
      hash.update(`${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      hash.update("missing");
    }
    hash.update("\n");
  }
  return hash.digest("hex");
}
async function statMtimes(paths) {
  const results = new Array(paths.length).fill(null);
  const STAT_BATCH_SIZE = 256;
  for (let start = 0; start < paths.length; start += STAT_BATCH_SIZE) {
    await Promise.all(paths.slice(start, start + STAT_BATCH_SIZE).map(async (filePath, offset) => {
      try {
        const entry = await stat(filePath);
        results[start + offset] = entry.mtimeMs;
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) return;
        throw error;
      }
    }));
  }
  return results;
}

// packages/remnic-core/src/corpus-scan-worker.entry.ts
if (!parentPort) throw new Error("corpus scan worker must run as a worker thread");
var port = parentPort;
var cancelled = /* @__PURE__ */ new Set();
function serializeError(error) {
  const payload = {
    name: error.name,
    message: error instanceof Error ? error.message : String(error)
  };
  if (error.code !== void 0) payload.code = error.code;
  return payload;
}
async function runJob(id, payload) {
  const checkCancelled = () => {
    if (cancelled.has(id)) throw abortError("corpus read aborted");
  };
  switch (payload.kind) {
    case "walk":
      return await collectContainedMarkdownPaths({
        baseDir: payload.baseDir,
        startDirs: payload.startDirs,
        propagateReadErrors: payload.propagateReadErrors,
        window: payload.window,
        checkCancelled
      });
    case "entity-entries-fingerprint":
      return await fingerprintEntityEntries(payload.entitiesDir);
    case "stat-mtimes":
      return await statMtimes(payload.paths);
  }
}
port.on("message", (message) => {
  if (message.cancel) {
    cancelled.add(message.id);
    return;
  }
  const { id } = message;
  const payload = message.payload;
  if (!payload) return;
  void runJob(id, payload).then((result) => {
    port.postMessage({ id, ok: true, result });
  }).catch((error) => {
    port.postMessage({ id, ok: false, error: serializeError(error) });
  }).finally(() => {
    cancelled.delete(id);
  });
});
