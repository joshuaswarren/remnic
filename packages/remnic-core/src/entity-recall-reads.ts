import path from "node:path";
import type { StorageManager } from "./storage.js";
import { isAbortError } from "./abort-error.js";
import { resolveNamespaceCapabilities } from "./capabilities.js";
import { collectNativeKnowledgeChunks, type NativeKnowledgeChunk } from "./native-knowledge.js";
import type { PluginConfig } from "./types.js";

export async function readNativeChunks(
  config: PluginConfig,
  recallNamespaces?: string[],
  abortSignal?: AbortSignal,
): Promise<NativeKnowledgeChunk[]> {
  if (!config.nativeKnowledge?.enabled) return [];
  return collectNativeKnowledgeChunks({
    workspaceDir: config.workspaceDir,
    memoryDir: config.memoryDir,
    config: config.nativeKnowledge,
    recallNamespaces: resolveNamespaceCapabilities(config).namespaces ? recallNamespaces : undefined,
    defaultNamespace: config.defaultNamespace,
    abortSignal,
  }).catch((err) => {
    // Cancellation is the caller giving up (issue #2291); degrade only genuine
    // read/sync failures, never a cancellation.
    if (isAbortError(err)) throw err;
    return [];
  });
}

export async function resolveEntityIndexStorages(
  storage: StorageManager,
  config: PluginConfig,
  recallNamespaces?: string[],
  namespaceStorage?: (namespace: string) => Promise<StorageManager>,
): Promise<StorageManager[]> {
  if (
    !resolveNamespaceCapabilities(config).namespaces ||
    !namespaceStorage ||
    !recallNamespaces ||
    recallNamespaces.length === 0
  ) {
    return [storage];
  }
  const storages: StorageManager[] = [];
  const seenDirs = new Set<string>();
  for (const namespace of new Set(recallNamespaces.map((namespace) => namespace.trim()).filter(Boolean))) {
    try {
      const scopedStorage = await namespaceStorage(namespace);
      const storageDir = path.resolve(scopedStorage.dir);
      if (seenDirs.has(storageDir)) continue;
      seenDirs.add(storageDir);
      storages.push(scopedStorage);
    } catch {
      continue;
    }
  }
  return storages.length > 0 ? storages : [storage];
}
