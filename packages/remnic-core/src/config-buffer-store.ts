/**
 * Buffer session-store config parsing (issue #3867), kept in a sibling module
 * so config.ts stays within its structural-ratchet ceiling (#1990 pattern).
 * The parsed field still lives on {@link PluginConfig}.
 */
import { coerceBool } from "./connectors/coerce.js";

/**
 * Buffer session-store config fields (issue #3867), contributed to
 * `PluginConfig` via interface extension so types.ts stays within its
 * structural-ratchet ceiling (the RecallNavigationSettings pattern).
 */
export interface BufferSessionStoreSettings {
  /** Append-only SQLite WAL session-buffer store (issue #3867); default false, falls back to per-session files without better-sqlite3. */
  bufferSessionWalEnabled: boolean;
}

/**
 * `bufferSessionWalEnabled` (default false): persist per-session buffer state
 * in an append-only SQLite WAL store (`state/buffer/sessions.sqlite`) instead
 * of rewriting one whole JSON file per session on every observe-path save.
 * The file backend stays the default; the WAL store falls back to it when
 * better-sqlite3 is unavailable.
 */
interface RawConfig {
  bufferSessionWalEnabled?: unknown;
}

export function parseBufferSessionStoreConfig(
  cfg: RawConfig,
): BufferSessionStoreSettings {
  return {
    bufferSessionWalEnabled: coerceBool(cfg.bufferSessionWalEnabled) ?? false,
  };
}
