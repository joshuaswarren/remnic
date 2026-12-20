/**
 * Session-log readers for the four supported hosts (Workbook #191 / #15269).
 *
 * Each reader is tolerant by design: host log formats evolve, so an
 * unparseable line is counted and skipped rather than aborting a whole
 * session. Only human turns (`user` / `assistant` text) are replayed; tool
 * calls, tool results, thinking blocks, compaction markers, and system
 * prompts never reach Remnic's memory.
 *
 * Sources:
 *   - hermes:   `<home>/.hermes/state.db` (sessions + messages tables) and
 *               `<home>/.hermes[/profiles/<name>]/sessions/*.jsonl`
 *   - openclaw: `<home>/.openclaw/agents/<agent>/sessions/*.jsonl`
 *   - claude:   `<home>/.claude/projects/<project>/<session>.jsonl` (Claude Code)
 *   - codex:    `<home>/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<uuid>.jsonl`
 */

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { isNotFoundError } from "../utils/errno.js";
import type { BackfillSession, BackfillSourceId, BackfillTurn } from "./types.js";

/** Hermes session kinds that are not the user's own conversations. */
export const BACKFILL_SYSTEM_SESSION_SOURCES: readonly string[] = [
  "cron",
  "subagent",
  "delegate",
  "batch",
];

const SYSTEM_SESSION_SOURCES = {
  cron: true,
  subagent: true,
  delegate: true,
  batch: true,
} satisfies Record<string, true>;

const contentSchema = z.union([
  z.string(),
  z.array(z.looseObject({ text: z.string().optional() })),
]);

function contentToText(content: z.infer<typeof contentSchema> | undefined | null): string {
  if (content === undefined || content === null) return "";
  if (Array.isArray(content)) {
    return content
      .map((block) => block.text ?? "")
      .filter((text) => text.length > 0)
      .join("\n")
      .trim();
  }
  return content.trim();
}

function isReplayableRole(role: string | undefined): role is "user" | "assistant" {
  return role === "user" || role === "assistant";
}

export interface ParsedSessionLog {
  sessionId?: string;
  startedAt?: string;
  sourceKind?: string;
  turns: BackfillTurn[];
  malformedLines: number;
}

interface JsonLineScan {
  values: unknown[];
  malformed: number;
}

function scanJsonLines(text: string): JsonLineScan {
  const values: unknown[] = [];
  let malformed = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      values.push(parsed);
    } catch {
      malformed += 1;
    }
  }
  return { values, malformed };
}

// ---------------------------------------------------------------------------
// Claude Code transcripts
// ---------------------------------------------------------------------------

const claudeLineSchema = z.looseObject({
  type: z.string().optional(),
  sessionId: z.string().optional(),
  timestamp: z.string().optional(),
  isSidechain: z.boolean().optional(),
  isMeta: z.boolean().optional(),
  message: z
    .looseObject({
      role: z.string().optional(),
      content: contentSchema.optional(),
    })
    .optional(),
});

export function parseClaudeSessionFile(text: string, filePath: string): ParsedSessionLog {
  const { values, malformed } = scanJsonLines(text);
  const turns: BackfillTurn[] = [];
  let sessionId = path.basename(filePath, path.extname(filePath));
  let startedAt: string | undefined;
  let malformedLines = malformed;
  let sawSidechain = false;
  for (const value of values) {
    const parsed = claudeLineSchema.safeParse(value);
    if (!parsed.success) {
      malformedLines += 1;
      continue;
    }
    const record = parsed.data;
    if (record.sessionId !== undefined && record.sessionId.length > 0) {
      sessionId = record.sessionId;
    }
    if (record.isSidechain === true) {
      sawSidechain = true;
      continue;
    }
    if (record.isMeta === true) continue;
    if (record.type !== "user" && record.type !== "assistant") continue;
    const role = record.message?.role ?? record.type;
    if (!isReplayableRole(role)) continue;
    const turnText = contentToText(record.message?.content);
    if (turnText.length === 0) continue;
    const turn: BackfillTurn = { role, text: turnText };
    if (record.timestamp !== undefined) turn.timestamp = record.timestamp;
    turns.push(turn);
    if (startedAt === undefined && record.timestamp !== undefined) {
      startedAt = record.timestamp;
    }
  }
  const result: ParsedSessionLog = { sessionId, turns, malformedLines };
  if (startedAt !== undefined) result.startedAt = startedAt;
  if (sawSidechain && turns.length === 0) result.sourceKind = "sidechain";
  return result;
}

// ---------------------------------------------------------------------------
// Codex CLI rollouts
// ---------------------------------------------------------------------------

const codexLineSchema = z.looseObject({
  timestamp: z.string().optional(),
  type: z.string().optional(),
  payload: z
    .looseObject({
      id: z.string().optional(),
      type: z.string().optional(),
      role: z.string().optional(),
      content: contentSchema.optional(),
      timestamp: z.string().optional(),
    })
    .optional(),
});

const CODEX_ROLLOUT_UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

function codexSessionIdFromPath(filePath: string): string {
  const name = path.basename(filePath);
  const match = CODEX_ROLLOUT_UUID.exec(name);
  return match?.[1] ?? path.basename(filePath, path.extname(filePath));
}

export function parseCodexSessionFile(text: string, filePath: string): ParsedSessionLog {
  const { values, malformed } = scanJsonLines(text);
  const turns: BackfillTurn[] = [];
  let sessionId = codexSessionIdFromPath(filePath);
  let startedAt: string | undefined;
  let malformedLines = malformed;
  for (const value of values) {
    const parsed = codexLineSchema.safeParse(value);
    if (!parsed.success) {
      malformedLines += 1;
      continue;
    }
    const record = parsed.data;
    const payload = record.payload;
    if (record.type === "session_meta" && payload !== undefined) {
      if (payload.id !== undefined && payload.id.length > 0) sessionId = payload.id;
      if (startedAt === undefined) startedAt = payload.timestamp ?? record.timestamp;
      continue;
    }
    if (record.type !== "response_item" || payload === undefined) continue;
    if (payload.type !== "message") continue;
    if (!isReplayableRole(payload.role)) continue;
    const turnText = contentToText(payload.content);
    if (turnText.length === 0) continue;
    const turn: BackfillTurn = { role: payload.role, text: turnText };
    if (record.timestamp !== undefined) turn.timestamp = record.timestamp;
    turns.push(turn);
    if (startedAt === undefined && record.timestamp !== undefined) {
      startedAt = record.timestamp;
    }
  }
  const result: ParsedSessionLog = { sessionId, turns, malformedLines };
  if (startedAt !== undefined) result.startedAt = startedAt;
  return result;
}

// ---------------------------------------------------------------------------
// OpenClaw session JSONL
// ---------------------------------------------------------------------------

const openclawTimestampSchema = z.union([
  z.string(),
  z.number().transform((value) => new Date(value).toISOString()),
]);

const openclawLineSchema = z.looseObject({
  type: z.string().optional(),
  id: z.string().optional(),
  timestamp: openclawTimestampSchema.optional(),
  message: z
    .looseObject({
      role: z.string().optional(),
      content: contentSchema.optional(),
      timestamp: openclawTimestampSchema.optional(),
    })
    .optional(),
});

export function parseOpenClawSessionFile(text: string, filePath: string): ParsedSessionLog {
  const { values, malformed } = scanJsonLines(text);
  const turns: BackfillTurn[] = [];
  let sessionId = path.basename(filePath, path.extname(filePath));
  let startedAt: string | undefined;
  let malformedLines = malformed;
  for (const value of values) {
    const parsed = openclawLineSchema.safeParse(value);
    if (!parsed.success) {
      malformedLines += 1;
      continue;
    }
    const record = parsed.data;
    if (record.type === "session") {
      if (record.id !== undefined && record.id.length > 0) sessionId = record.id;
      if (startedAt === undefined) startedAt = record.timestamp;
      continue;
    }
    const message = record.message;
    if (message === undefined) continue;
    if (!isReplayableRole(message.role)) continue;
    const turnText = contentToText(message.content);
    if (turnText.length === 0) continue;
    const timestamp = message.timestamp ?? record.timestamp;
    const turn: BackfillTurn = { role: message.role, text: turnText };
    if (timestamp !== undefined) turn.timestamp = timestamp;
    turns.push(turn);
    if (startedAt === undefined && timestamp !== undefined) startedAt = timestamp;
  }
  const result: ParsedSessionLog = { sessionId, turns, malformedLines };
  if (startedAt !== undefined) result.startedAt = startedAt;
  return result;
}

// ---------------------------------------------------------------------------
// Hermes transcripts (JSONL message dumps)
// ---------------------------------------------------------------------------

const hermesTranscriptLineSchema = z.looseObject({
  role: z.string().optional(),
  content: contentSchema.optional(),
  timestamp: openclawTimestampSchema.optional(),
});

export function parseHermesTranscriptFile(text: string, filePath: string): ParsedSessionLog {
  const { values, malformed } = scanJsonLines(text);
  const turns: BackfillTurn[] = [];
  let startedAt: string | undefined;
  let malformedLines = malformed;
  for (const value of values) {
    const parsed = hermesTranscriptLineSchema.safeParse(value);
    if (!parsed.success) {
      malformedLines += 1;
      continue;
    }
    const record = parsed.data;
    if (!isReplayableRole(record.role)) continue;
    const turnText = contentToText(record.content);
    if (turnText.length === 0) continue;
    const turn: BackfillTurn = { role: record.role, text: turnText };
    if (record.timestamp !== undefined) turn.timestamp = record.timestamp;
    turns.push(turn);
    if (startedAt === undefined && record.timestamp !== undefined) {
      startedAt = record.timestamp;
    }
  }
  const result: ParsedSessionLog = {
    sessionId: path.basename(filePath, path.extname(filePath)),
    turns,
    malformedLines,
  };
  if (startedAt !== undefined) result.startedAt = startedAt;
  return result;
}

// ---------------------------------------------------------------------------
// Hermes state.db (SQLite: sessions + messages)
// ---------------------------------------------------------------------------

const sqliteSecondsSchema = z.union([
  z.number().transform((value) => new Date(value * 1000).toISOString()),
  z.string(),
]);

const hermesSessionRowSchema = z.looseObject({
  id: z.string(),
  source: z.string().optional(),
  started_at: sqliteSecondsSchema.nullable().optional(),
});

const hermesMessageRowSchema = z.looseObject({
  role: z.string().nullable().optional(),
  content: z
    .union([z.string(), z.array(z.looseObject({ text: z.string().optional() })), z.null()])
    .optional(),
  timestamp: sqliteSecondsSchema.nullable().optional(),
  active: z.number().nullable().optional(),
});

export interface HermesStateDbOptions {
  includeSystemSources?: boolean;
}

/**
 * Read Hermes sessions from its SQLite state store, read-only. Returns `[]`
 * when the file is missing or lacks the `sessions`/`messages` tables (an
 * unrelated or newer store layout must not crash a backfill run).
 */
export function readHermesStateDb(dbPath: string, options: HermesStateDbOptions = {}): BackfillSession[] {
  if (!existsSync(dbPath)) return [];
  const db = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
  try {
    const tableRows = z.array(z.looseObject({ name: z.string() })).safeParse(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(),
    );
    if (!tableRows.success) return [];
    const tables = new Set(tableRows.data.map((row) => row.name));
    if (!tables.has("sessions") || !tables.has("messages")) return [];

    const sessionRows = z
      .array(hermesSessionRowSchema)
      .safeParse(db.prepare("SELECT * FROM sessions").all());
    if (!sessionRows.success) return [];

    const messagesStatement = db.prepare(
      "SELECT * FROM messages WHERE session_id = ? ORDER BY id ASC",
    );
    const sessions: BackfillSession[] = [];
    for (const sessionRow of sessionRows.data) {
      if (
        options.includeSystemSources !== true &&
        sessionRow.source !== undefined &&
        Object.hasOwn(SYSTEM_SESSION_SOURCES, sessionRow.source)
      ) {
        continue;
      }
      const messageRows = z
        .array(hermesMessageRowSchema)
        .safeParse(messagesStatement.all(sessionRow.id));
      if (!messageRows.success) continue;
      const turns: BackfillTurn[] = [];
      let startedAt = sessionRow.started_at ?? undefined;
      for (const row of messageRows.data) {
        if (row.active === 0) continue;
        if (!isReplayableRole(row.role ?? undefined)) continue;
        const turnText = contentToText(row.content);
        if (turnText.length === 0) continue;
        const turn: BackfillTurn = { role: row.role === "user" ? "user" : "assistant", text: turnText };
        if (row.timestamp !== undefined && row.timestamp !== null) turn.timestamp = row.timestamp;
        turns.push(turn);
        if (startedAt === undefined && row.timestamp !== undefined && row.timestamp !== null) {
          startedAt = row.timestamp;
        }
      }
      if (turns.length === 0) continue;
      const session: BackfillSession = {
        source: "hermes",
        sessionId: sessionRow.id,
        path: `${dbPath}#${sessionRow.id}`,
        turns,
      };
      if (sessionRow.source !== undefined) session.sourceKind = sessionRow.source;
      if (startedAt !== undefined) session.startedAt = startedAt;
      sessions.push(session);
    }
    return sessions;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export interface DiscoverBackfillOptions {
  homeDir: string;
  sources: readonly BackfillSourceId[];
  /** Explicit directory to scan instead of the host defaults. */
  dir?: string;
  includeSystemSources?: boolean;
}

export interface BackfillMalformedFile {
  path: string;
  error: string;
}

export interface BackfillDiscoveryResult {
  sessions: BackfillSession[];
  malformedSessionFiles: BackfillMalformedFile[];
}

async function listDirSafe(dirPath: string): Promise<string[]> {
  try {
    return await readdir(dirPath);
  } catch (error) {
    if (isNotFoundError(error)) return [];
    throw error;
  }
}

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    return info.isDirectory();
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

async function listJsonlFilesRecursive(rootDir: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await listDirSafe(dir)) {
      const full = path.join(dir, entry);
      if (await isDirectory(full)) await walk(full);
      else if (entry.endsWith(".jsonl")) found.push(full);
    }
  }
  if (await isDirectory(rootDir)) await walk(rootDir);
  return found.sort();
}

function sessionFromFile(
  source: BackfillSourceId,
  filePath: string,
  text: string,
): BackfillSession {
  const parsed =
    source === "claude"
      ? parseClaudeSessionFile(text, filePath)
      : source === "codex"
        ? parseCodexSessionFile(text, filePath)
        : source === "openclaw"
          ? parseOpenClawSessionFile(text, filePath)
          : parseHermesTranscriptFile(text, filePath);
  const session: BackfillSession = {
    source,
    sessionId: parsed.sessionId ?? path.basename(filePath, path.extname(filePath)),
    path: filePath,
    turns: parsed.turns,
  };
  if (parsed.sourceKind !== undefined) session.sourceKind = parsed.sourceKind;
  if (parsed.startedAt !== undefined) session.startedAt = parsed.startedAt;
  return session;
}

function detectSourceFromPath(filePath: string): BackfillSourceId | undefined {
  const normalized = filePath.split(path.sep).join("/").toLowerCase();
  if (normalized.includes("/.claude/")) return "claude";
  if (normalized.includes("/.codex/")) return "codex";
  if (normalized.includes("/.openclaw/")) return "openclaw";
  if (normalized.includes("/.hermes/")) return "hermes";
  if (path.basename(normalized).startsWith("rollout-")) return "codex";
  return undefined;
}

function detectSourceFromContent(filePath: string, text: string): BackfillSourceId {
  let best: BackfillSourceId = "claude";
  let bestTurns = -1;
  const candidates: BackfillSourceId[] = ["hermes", "openclaw", "claude", "codex"];
  for (const candidate of candidates) {
    const parsed = sessionFromFile(candidate, filePath, text);
    if (parsed.turns.length > bestTurns) {
      best = candidate;
      bestTurns = parsed.turns.length;
    }
  }
  return best;
}

async function readSessionFile(
  source: BackfillSourceId,
  filePath: string,
  malformed: BackfillMalformedFile[],
): Promise<BackfillSession | undefined> {
  try {
    const text = await readFile(filePath, "utf8");
    return sessionFromFile(source, filePath, text);
  } catch (error) {
    malformed.push({
      path: filePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

async function collectDefaultHostFiles(
  homeDir: string,
  source: BackfillSourceId,
): Promise<string[]> {
  if (source === "claude") {
    return listJsonlFilesRecursive(path.join(homeDir, ".claude", "projects"));
  }
  if (source === "codex") {
    return listJsonlFilesRecursive(path.join(homeDir, ".codex", "sessions"));
  }
  if (source === "openclaw") {
    const agentsDir = path.join(homeDir, ".openclaw", "agents");
    const files: string[] = [];
    for (const agent of await listDirSafe(agentsDir)) {
      const sessionsDir = path.join(agentsDir, agent, "sessions");
      if (await isDirectory(sessionsDir)) {
        files.push(...(await listJsonlFilesRecursive(sessionsDir)));
      }
    }
    return files.sort();
  }
  // hermes: transcripts plus profiles; state.db files are added separately.
  const home = path.join(homeDir, ".hermes");
  const files = await listJsonlFilesRecursive(path.join(home, "sessions"));
  for (const profile of await listDirSafe(path.join(home, "profiles"))) {
    const profileSessions = path.join(home, "profiles", profile, "sessions");
    if (await isDirectory(profileSessions)) {
      files.push(...(await listJsonlFilesRecursive(profileSessions)));
    }
  }
  return files.sort();
}

async function collectHermesStateDbs(homeDir: string, dirOverride?: string): Promise<string[]> {
  if (dirOverride !== undefined) {
    const candidate = path.join(dirOverride, "state.db");
    return existsSync(candidate) ? [candidate] : [];
  }
  const home = path.join(homeDir, ".hermes");
  const dbs: string[] = [];
  const rootDb = path.join(home, "state.db");
  if (existsSync(rootDb)) dbs.push(rootDb);
  for (const profile of await listDirSafe(path.join(home, "profiles"))) {
    const profileDb = path.join(home, "profiles", profile, "state.db");
    if (existsSync(profileDb)) dbs.push(profileDb);
  }
  return dbs.sort();
}

/**
 * Discover session logs for the requested sources. With `dir`, scans that
 * directory recursively instead of the host defaults; when more than one
 * source is allowed the reader is chosen from the path shape, then from
 * whichever parser recovers the most turns.
 */
export async function discoverBackfillSessions(
  options: DiscoverBackfillOptions,
): Promise<BackfillDiscoveryResult> {
  const sessions: BackfillSession[] = [];
  const malformedSessionFiles: BackfillMalformedFile[] = [];
  const includeSystemSources = options.includeSystemSources === true;

  if (options.dir !== undefined) {
    const root = path.resolve(options.dir);
    const files = await listJsonlFilesRecursive(root);
    for (const filePath of files) {
      let source: BackfillSourceId;
      if (options.sources.length === 1) {
        source = options.sources[0];
      } else {
        const byPath = detectSourceFromPath(filePath);
        if (byPath !== undefined && options.sources.includes(byPath)) {
          source = byPath;
        } else {
          const text = await readFile(filePath, "utf8").catch(() => "");
          source = detectSourceFromContent(filePath, text);
        }
      }
      const session = await readSessionFile(source, filePath, malformedSessionFiles);
      if (session !== undefined) sessions.push(session);
    }
    if (options.sources.includes("hermes")) {
      for (const dbPath of await collectHermesStateDbs(options.homeDir, root)) {
        try {
          sessions.push(...readHermesStateDb(dbPath, { includeSystemSources }));
        } catch (error) {
          malformedSessionFiles.push({
            path: dbPath,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return { sessions, malformedSessionFiles };
  }

  for (const source of options.sources) {
    const files = await collectDefaultHostFiles(options.homeDir, source);
    for (const filePath of files) {
      const session = await readSessionFile(source, filePath, malformedSessionFiles);
      if (session !== undefined) sessions.push(session);
    }
  }
  if (options.sources.includes("hermes")) {
    for (const dbPath of await collectHermesStateDbs(options.homeDir)) {
      try {
        sessions.push(...readHermesStateDb(dbPath, { includeSystemSources }));
      } catch (error) {
        malformedSessionFiles.push({
          path: dbPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return { sessions, malformedSessionFiles };
}
