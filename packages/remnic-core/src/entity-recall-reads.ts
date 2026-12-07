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
