import {
  DEFAULT_UNTRUSTED_ORIGINS,
  isUntrustedOrigin,
  parseOriginClass,
} from "./security/origin-authority.js";
import type { PluginConfig } from "./types.js";
import {
  buildStandingMemoryBlock,
  lintStandingBlockVolatility,
  type StandingMemoryEntry,
} from "./standing-memory-block.js";

export interface StandingMemorySource {
  id?: string;
  path?: string;
  content: string;
  frontmatter: {
    id?: unknown;
    pinned?: unknown;
    updated?: unknown;
    origin?: unknown;
    status?: unknown;
    toolScoped?: unknown;
    sourceConnector?: unknown;
  };
}

export function memoriesToStandingEntries(
  memories: readonly StandingMemorySource[],
  opts: { requestingConnector?: string } = {},
): StandingMemoryEntry[] {
  const entries: StandingMemoryEntry[] = [];
  for (const memory of memories) {
    const id = String(memory.frontmatter.id ?? memory.id ?? memory.path ?? "");
    if (!id) continue;
    if (isUntrustedOrigin(parseOriginClass(memory.frontmatter.origin), DEFAULT_UNTRUSTED_ORIGINS)) {
      continue;
    }
    if (typeof memory.frontmatter.status === "string" && memory.frontmatter.status !== "active") {
      continue;
    }
    const requestingConnector = opts.requestingConnector?.trim();
    const memoryConnector =
      typeof memory.frontmatter.sourceConnector === "string" ? memory.frontmatter.sourceConnector.trim() : "";
    if (memory.frontmatter.toolScoped === true && memoryConnector && requestingConnector && memoryConnector !== requestingConnector) {
      continue;
    }
    const description =
      memory.content
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith("---")) ?? "";
    if (description.length < 8) continue;
    if (lintStandingBlockVolatility(description).length > 0) continue;
    const pinned = memory.frontmatter.pinned === true;
    const lastChangedAt =
      typeof memory.frontmatter.updated === "string" ? memory.frontmatter.updated : undefined;
    entries.push({ id, description: description.slice(0, 200), pinned, lastChangedAt });
  }
  return entries;
}

export function renderStandingMemoryBlock(config: PluginConfig, entries: StandingMemoryEntry[]): string {
  if (!config.recallStandingBlock || entries.length === 0) return "";
  try {
    return buildStandingMemoryBlock({
      entries,
      nowMs: Date.now(),
      maxChars: config.standingBlockMaxChars,
      freshDays: config.standingBlockFreshDays,
    }).text;
  } catch {
    return "";
  }
}

export function prefixStandingMemoryBlock(
  recallResult: string,
  standingText: string,
  budgetChars?: number,
): string {
  if (standingText.length === 0) return recallResult;
  if (budgetChars === 0) return recallResult;
  const combined = `${standingText}\n\n${recallResult}`;
  if (!budgetChars || combined.length <= budgetChars) return combined;
  return combined.slice(0, budgetChars);
}

/**
 * Per-session/24h freeze for the rendered standing block (Workbook #238).
 *
 * The standing block is the UPPER part of the recall payload: everything
 * after it is per-turn dynamic recall. Rebuilding the block every turn —
 * a full corpus read plus a `Date.now()` band classification — lets one
 * drifted band edge or one mid-session memory write change the prefix
 * bytes and invalidate the whole warm KV prefix. Freezing the RENDERED
 * text per session (sessionless calls share one slot) for at most 24h
 * keeps the upper bytes identical across turns; freshness still reaches
 * the model through the volatile tail.
 *
 * A cache hit skips `readAllMemories` entirely — the freeze also removes
 * the per-turn corpus scan the standing block used to pay for.
 */
export const STANDING_BLOCK_FREEZE_TTL_MS = 24 * 60 * 60 * 1000;
/** Bound on live freeze slots; oldest-inserted entries evict first. */
export const STANDING_BLOCK_FREEZE_MAX_ENTRIES = 256;

export interface StandingBlockFreezeEntry {
  text: string;
  builtAtMs: number;
}

export class StandingBlockFreezeCache {
  private readonly entries = new Map<string, StandingBlockFreezeEntry>();

  constructor(
    private readonly ttlMs: number = STANDING_BLOCK_FREEZE_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Freeze key: the conversation session plus the requesting connector,
   * because tool-scoped memories filter differently per connector. A
   * sessionless call shares one implicit slot.
   */
  static keyFor(sessionKey: string | undefined, sourceConnector: string | undefined): string {
    return `${sessionKey ?? ""}\u0000${sourceConnector?.trim() ?? ""}`;
  }

  /** Frozen text, or null on miss/expiry. Expired entries are dropped. */
  get(key: string): string | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.now() - entry.builtAtMs >= this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    return entry.text;
  }

  /**
   * Freeze the rendered block. Empty renders are NOT cached: the
   * empty→content transition is exactly when the TOC must first appear,
   * and an empty-corpus scan is already hot-cached downstream. Only a
   * thrown read or render error also bypasses the cache and retries next
   * turn — a deterministic non-empty build reproduces identical bytes.
   */
  set(key: string, text: string): void {
    if (text.length === 0) {
      this.entries.delete(key);
      return;
    }
    if (this.entries.size >= STANDING_BLOCK_FREEZE_MAX_ENTRIES && !this.entries.has(key)) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(key, { text, builtAtMs: this.now() });
  }
}
