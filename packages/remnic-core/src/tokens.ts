/**
 * Token management for Remnic multi-connector auth.
 *
 * Manages per-connector tokens in ~/.remnic/tokens.json.
 * Each connector gets a unique token with a recognizable prefix.
 */

import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { openBetterSqlite3 } from "./runtime/better-sqlite.js";
import { resolveHomeDir } from "./runtime/env.js";
import { isNotFoundError } from "./utils/errno.js";
import {
  TOKEN_CAPABILITIES_VERSION,
  normalizeCapabilities,
  type TokenCapabilities,
} from "./access-token-capabilities.js";

export interface TokenEntry {
  token: string;
  connector: string;
  createdAt: string;
  /**
   * Versioned capabilities record (issue #1837). PRESENT ⇒ the token was
   * minted by the capability-aware path; its ops/namespaces axes are
   * enforced (absent axis ⇒ unrestricted on that axis; empty array ⇒ deny
   * all; non-empty ⇒ allow-list). ABSENT ⇒ a pre-feature legacy entry ⇒
   * unrestricted (full access), purely for backward compatibility — this is
   * the ONLY path by which full access is granted by omission. Every new
   * token carries an explicit record (even `{ version: 1 }` for a deliberate
   * unrestricted mint), so a new token can never silently gain full access.
   */
  capabilities?: TokenCapabilities;
  /** OAuth refresh token bound to this connector entry; never accepted as a bearer access token. */
  refreshToken?: string;
  refreshClientId?: string;
}

export interface TokenStore {
  tokens: TokenEntry[];
}

const TOKEN_PREFIXES: Record<string, string> = {
  "openclaw": "remnic_oc_",
  "claude-code": "remnic_cc_",
  "codex-cli": "remnic_cx_",
  "codex": "remnic_cx_",
  "hermes": "remnic_hm_",
  "pi": "remnic_pi_",
  "omp": "remnic_op_",
  "replit": "remnic_rl_",
  "cursor": "remnic_cu_",
  "cline": "remnic_cl_",
  "github-copilot": "remnic_gh_",
  "roo-code": "remnic_rc_",
  "windsurf": "remnic_ws_",
  "amp": "remnic_am_",
  "generic-mcp": "remnic_gm_",
  "chatgpt": "remnic_cg_",
};

/**
 * Connector ids minted by the OAuth facade (remnic-server oauth.ts), one per
 * linked app so linking one app never rotates another app's token:
 * `chatgpt`, `claude-ai`, and `oauth-app-<origin>` (percent-encoded
 * scheme + redirect host + port) for any other app.
 * Tokens under these ids are pinned to `/mcp` by the access server's path
 * policy.
 */
export const OAUTH_CONNECTOR_IDS = ["chatgpt", "claude-ai"] as const;

/** Prefix for per-origin OAuth connector ids of apps other than ChatGPT/Claude. */
export const OAUTH_APP_CONNECTOR_PREFIX = "oauth-app-";

/** True when `connector` is an OAuth-minted connector (pinned to `/mcp`). */
export function isOAuthConnector(connector: string | undefined): boolean {
  if (connector === undefined) return false;
  return (
    OAUTH_CONNECTOR_IDS.some((id) => id === connector) ||
    connector.startsWith(OAUTH_APP_CONNECTOR_PREFIX)
  );
}

function oauthTokenPrefix(connector: string): string | undefined {
  if (connector === "claude-ai") return "remnic_ca_";
  if (connector.startsWith(OAUTH_APP_CONNECTOR_PREFIX)) return "remnic_oa_";
  return undefined;
}

export function defaultTokensPath(): string {
  return path.join(resolveHomeDir(), ".remnic", "tokens.json");
}

function legacyTokensPath(): string {
  return path.join(resolveHomeDir(), ".engram", "tokens.json");
}

function resolveReadPath(tokensPath?: string): string {
  const primary = tokensPath ?? defaultTokensPath();
  if (tokensPath) return primary;
  if (fs.existsSync(primary)) return primary;
  const legacy = legacyTokensPath();
  return fs.existsSync(legacy) ? legacy : primary;
}

function ensureDir(filePath: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
}

const nonEmptyString = z.string().min(1);
const tokenEntrySchema = z.object({
  token: nonEmptyString,
  connector: nonEmptyString,
  createdAt: nonEmptyString.catch(new Date(0).toISOString()),
  capabilities: z.unknown().optional(),
  refreshToken: nonEmptyString.optional(),
  refreshClientId: nonEmptyString.optional(),
});

function validateTokenEntry(raw: unknown, index: number): TokenEntry {
  const parsed = tokenEntrySchema.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    const reason = field ? `${String(field)} must be a non-empty string` : "expected object";
    throw new Error(`invalid token entry at index ${index}: ${reason}`);
  }
  const { capabilities, ...entry } = parsed.data;
  if (capabilities === undefined) return entry;
  return { ...entry, capabilities: normalizeCapabilities(capabilities) };
}

function parseTokenStore(rawText: string, filePath: string): { store: TokenStore; migratedLegacy: boolean } {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `failed to parse token store at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (record.tokens !== undefined) {
      if (!Array.isArray(record.tokens)) {
        throw new Error(`invalid token store at ${filePath}: tokens must be an array`);
      }
      return {
        store: {
          tokens: record.tokens.map((entry, index) => validateTokenEntry(entry, index)),
        },
        migratedLegacy: false,
      };
    }

    // Migrate legacy flat-map format: { "connector": "token_value", ... }
    const migrated: TokenEntry[] = [];
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === "string" && value.length > 0) {
        migrated.push(
          validateTokenEntry(
            { token: value, connector: key, createdAt: new Date().toISOString() },
            migrated.length,
          ),
        );
      }
    }
    if (migrated.length > 0) {
      return { store: { tokens: migrated }, migratedLegacy: true };
    }
  }

  throw new Error(`invalid token store at ${filePath}: expected token array or legacy connector map`);
}

// Lock a stable sidecar, not the replaced JSON inode. SQLite releases the lock even on process death.
function withTokenStoreLock<T>(tokensPath: string | undefined, mutate: () => T): T {
  const file = tokensPath ?? defaultTokensPath();
  ensureDir(file);
  const lock = openBetterSqlite3(`${file}-write-lock`, { timeout: 1000 });
  try {
    lock.exec("BEGIN IMMEDIATE");
    return mutate();
  } finally {
    lock.close();
  }
}

function readTokenStore(tokensPath?: string) {
  const p = resolveReadPath(tokensPath);
  try {
    return parseTokenStore(fs.readFileSync(p, "utf8"), p);
  } catch (error) {
    if (isNotFoundError(error)) return { store: { tokens: [] }, migratedLegacy: false };
    throw error;
  }
}

export function loadTokenStore(tokensPath?: string): TokenStore {
  const { store, migratedLegacy } = readTokenStore(tokensPath);
  if (!migratedLegacy) return store;
  try {
    return withTokenStoreLock(tokensPath, () => {
      // Another writer may have migrated or revoked an entry since the first read.
      const current = readTokenStore(tokensPath);
      if (current.migratedLegacy) writeTokenStore(current.store, tokensPath);
      return current.store;
    });
  } catch {
    // Migration is best effort, including on read-only filesystems.
    return store;
  }
}

function fsyncDirectoryBestEffort(dirPath: string): void {
  let dirFd: number | null = null;
  try {
    dirFd = fs.openSync(dirPath, "r");
    fs.fsyncSync(dirFd);
  } catch {
    // Directory fsync is not supported on every platform/filesystem.
  } finally {
    if (dirFd !== null) {
      try { fs.closeSync(dirFd); } catch { /* ignore */ }
    }
  }
}

export function saveTokenStore(store: TokenStore, tokensPath?: string): void {
  withTokenStoreLock(tokensPath, () => writeTokenStore(store, tokensPath));
}

function writeTokenStore(store: TokenStore, tokensPath?: string): void {
  const p = tokensPath ?? defaultTokensPath();
  const validated: TokenStore = {
    tokens: store.tokens.map((entry, index) => validateTokenEntry(entry, index)),
  };
  const dir = path.dirname(p);
  const tmpPath = path.join(dir, `.${path.basename(p)}.${process.pid}.${randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, "w", 0o600);
    fs.writeFileSync(fd, JSON.stringify(validated, null, 2) + "\n", "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, p);
    // Tighten permissions on pre-existing files after atomic replacement.
    try { fs.chmodSync(p, 0o600); } catch { /* ignore on platforms without chmod */ }
    fsyncDirectoryBestEffort(dir);
    invalidateTokenCache();
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

/**
 * Build a TokenEntry candidate WITHOUT saving it to the store.
 * Callers use this when they need to defer the save until after a
 * dependent write (e.g. Hermes config.yaml) succeeds — see
 * commitTokenEntry() to persist the candidate.
 */
export function buildTokenEntry(connector: string, capabilities?: TokenCapabilities): TokenEntry {
  const prefix = TOKEN_PREFIXES[connector] ?? oauthTokenPrefix(connector) ?? "remnic_xx_";
  const token = prefix + randomBytes(24).toString("hex");
  // Every newly-built entry carries an EXPLICIT capabilities record (issue
  // #1837). When none is requested, record a deliberate unrestricted
  // `{ version: 1 }` — never an omitted field — so "full access via omission"
  // is reachable only by pre-feature legacy entries lacking the marker.
  return {
    token,
    connector,
    createdAt: new Date().toISOString(),
    capabilities: capabilities ?? { version: TOKEN_CAPABILITIES_VERSION },
  };
}

function replaceConnectorToken(store: TokenStore, entry: TokenEntry, tokensPath?: string): void {
  store.tokens = store.tokens.filter((t) => t.connector !== entry.connector);
  store.tokens.push(entry);
  writeTokenStore(store, tokensPath);
}

/** Rollback owns only the token installed here, never later changes to this or other grants. */
export function commitTokenEntry(entry: TokenEntry, tokensPath?: string): () => void {
  const { connector, token } = entry;
  const prior = withTokenStoreLock(tokensPath, () => {
    const { store } = readTokenStore(tokensPath);
    const previous = store.tokens.find((candidate) => candidate.connector === connector);
    replaceConnectorToken(store, entry, tokensPath);
    return previous;
  });
  return () => rollbackTokenEntry(connector, token, prior, tokensPath);
}

export function rollbackTokenEntry(
  connector: string,
  token: string,
  prior: TokenEntry | undefined,
  tokensPath?: string,
): void {
  if (prior && prior.connector !== connector) throw new Error("Token rollback connector mismatch");
  withTokenStoreLock(tokensPath, () => {
    const { store } = readTokenStore(tokensPath);
    const index = store.tokens.findIndex((item) => item.connector === connector && item.token === token);
    if (index < 0) return;
    if (prior) store.tokens[index] = prior;
    else store.tokens.splice(index, 1);
    writeTokenStore(store, tokensPath);
  });
}

export function rotateRefreshToken(
  matches: (credential: string, clientId?: string) => boolean,
  nextRefreshToken: string,
  tokensPath?: string,
): TokenEntry | undefined {
  return withTokenStoreLock(tokensPath, () => {
    const { store } = readTokenStore(tokensPath);
    const existing = store.tokens.find((entry) =>
      entry.refreshToken !== undefined && matches(entry.refreshToken, entry.refreshClientId),
    );
    if (!existing) return undefined;
    const replacement = buildTokenEntry(existing.connector, existing.capabilities);
    replacement.refreshToken = nextRefreshToken;
    if (existing.refreshClientId) replacement.refreshClientId = existing.refreshClientId;
    replaceConnectorToken(store, replacement, tokensPath);
    return replacement;
  });
}

export function generateToken(
  connector: string,
  tokensPath?: string,
  capabilities?: TokenCapabilities,
): TokenEntry {
  const entry = buildTokenEntry(connector, capabilities);
  commitTokenEntry(entry, tokensPath);
  return entry;
}

export function listTokens(tokensPath?: string): TokenEntry[] {
  return loadTokenStore(tokensPath).tokens.map(({ refreshToken, refreshClientId, ...listed }) => listed);
}

export function revokeToken(connector: string, tokensPath?: string): boolean {
  return withTokenStoreLock(tokensPath, () => {
    const { store } = readTokenStore(tokensPath);
    const tokens = store.tokens.filter((t) => t.connector !== connector);
    if (tokens.length === store.tokens.length) return false;
    writeTokenStore({ tokens }, tokensPath);
    return true;
  });
}

export function getAllValidTokens(tokensPath?: string): string[] {
  return loadTokenStore(tokensPath).tokens.map((t) => t.token);
}

// Cached token-entry snapshot to avoid synchronous disk I/O on every HTTP
// request. Re-reads tokens.json at most once per TTL interval (default 5s).
// There is deliberately exactly ONE cache: validation (token strings) and
// identity (connector ids) are derived from the SAME snapshot, so a token
// can never validate against a fresher snapshot than the one that resolves
// its connector. saveTokenStore() invalidates on every mutation, so a
// freshly minted or revoked token is coherent immediately.
const TOKEN_CACHE_TTL_MS = 5_000;
let _cachedEntries: TokenEntry[] = [];
let _cachedAt = 0;
let _cachedPath: string | undefined;

function invalidateTokenCache(): void {
  _cachedEntries = [];
  _cachedAt = 0;
  _cachedPath = undefined;
}

/** Cached token-entry snapshot ({token, connector} pairs). */
export function getAllValidTokenEntriesCached(tokensPath?: string): readonly TokenEntry[] {
  const now = Date.now();
  if (now - _cachedAt < TOKEN_CACHE_TTL_MS && tokensPath === _cachedPath) return _cachedEntries;
  _cachedEntries = loadTokenStore(tokensPath).tokens;
  _cachedAt = now;
  _cachedPath = tokensPath;
  return _cachedEntries;
}

export function getAllValidTokensCached(tokensPath?: string): string[] {
  return getAllValidTokenEntriesCached(tokensPath).map((entry) => entry.token);
}

export function resolveConnectorFromToken(token: string, tokensPath?: string): string | undefined {
  return loadTokenStore(tokensPath).tokens.find((t) => t.token === token)?.connector;
}
