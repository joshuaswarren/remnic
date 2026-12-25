/**
 * Recurring tool failures from the LCM archive, as redacted JSONL for eval miners.
 *
 * Redaction is an allow-list. A word leaves the archive only when it is in the vocabulary below, is a known
 * error code, or is an error class name built from vocabulary words. Everything else becomes `<*>`, so a secret,
 * path, address or name needs no pattern of its own to be removed.
 */
import { createHash } from "node:crypto";
import { constants } from "node:os";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import type { BetterSqlite3Database } from "../runtime/better-sqlite.js";

const MASK = "<*>";
const PAGE_ROWS = 500;
const MAX_LINE_CHARS = 400;
const EXIT_HEADER_CHARS = 400;
const MAX_MESSAGE_IDS = 5;

function wordSet(words: string): ReadonlySet<string> {
  return new Set(words.trim().split(/\s+/));
}

/** Words that are safe to export but too general to tell one failure from another. */
const COMMON_WORDS = wordSet(`
  a address after an and any are argument arguments as at attribute bash be been before branch buffer but by call
  called calling can cannot can't code command commit config connect connection content could data database decode did
  directories directory do does doesn't encode error errors exception exit exited expected fail failed failure fatal
  file files first for format from function git had has have host hostname http https id if import in index input
  instead into io is it its json key line list local lookup match matches max memory merge message method module name
  network no node not npm null number object of on once only open operation option or os other output package parameter
  parent parse patch path pipe pointer port process program properties property protocol python read reading recent
  recursion reference replace request requires response retries return returned run runtime schema seconds server
  service sh shell should signal so sqlite state status string support symbol syntax system tag test tests than that
  the then there this to token tokens tool try type types unicode up url usage use used user using value variable
  version was were when while will with without would write writing you your zsh
`);

/** Words that tell one failure from another. A signature needs one of these, an error code or an error class name. */
const SPECIFIC_WORDS = wordSet(`
  abort aborted already ambiguous assertion assignable authentication bad blocked broken canceled cancelled changed
  circular closed conflict conflicts corrupt crashed denied deprecated division duplicate empty exceeded exist exists
  expired find forbidden found full illegal implemented incompatible indentation integrity interrupted invalid killed
  limit locked mismatch mismatched missing modified necessary operational overflow permission quota range rate reached
  refused rejected repository required reset resolve segmentation stale such timed timeout unable unauthorized
  unavailable unbound undefined unexpected unhandled unknown unreachable unrecognized unresolved unsupported wrong yet
  zero
`);

const ERROR_CODES = new Set([
  ...Object.keys(constants.errno),
  ...Object.keys(constants.signals),
  ...["ELIFECYCLE", "EINTEGRITY", "ERESOLVE", "EUSAGE"],
]);

/** Tool names common to coding agents. An MCP tool name can name a customer or a project, so it becomes `mcp`. */
const TOOL_NAMES = wordSet(`
  apply_patch bash bashexecution edit exec exec_command glob grep ls multiedit notebookedit process read read_file
  run_shell_command shell skill task todowrite update_plan view_image web_fetch web_search webfetch websearch write
  write_file write_stdin
`);

const NUMBERED_WORDS = wordSet("code errno exit http status");
const TOOL_PART_KINDS = wordSet("tool_call tool_result patch file_read file_write");

const TAG = /<\/?[a-z_]{1,40}>/gi;
const EDGE_PUNCTUATION = /^[^a-z0-9]{1,16}|[^a-z0-9]{1,16}$/gi;
const ERROR_CLASS = /^[A-Z][A-Za-z]{2,60}$/;
const EXIT_HEADER = /^(?:exit code:?|process exited with code) (-?\d{1,10})\b/im;
const HARNESS_LINE = /^(?:exit code|process exited|chunk id|wall time|original token count|traceback|output:$)/i;
const ERROR_START = /^[^a-z0-9]{0,8}[a-z0-9_.$]{0,80}(?:error|exception|fatal|panic)\b/i;
const ERROR_HINT =
  /error|exception|fail|fatal|denied|not found|no such|cannot|can't|unable|invalid|timed out|refused|missing|undefined/i;

const textSchema = z.union([
  z.string(),
  z
    .array(
      z.union([
        z.string(),
        z.object({ text: z.string() }).transform((block) => block.text),
        z.unknown().transform(() => ""),
      ])
    )
    .transform((blocks) => blocks.join("\n")),
  z.unknown().transform(() => ""),
]);

const payloadSchema = z.object({
  id: z.string().nullish(),
  name: z.string().nullish(),
  output: textSchema.nullish(),
  content: textSchema.nullish(),
  exitCode: z.number().nullish(),
  is_error: z.boolean().nullish(),
  isError: z.boolean().nullish(),
});

/** Codex shell tools wrap their output in this JSON object. */
const codexOutputSchema = z.object({
  output: z.string(),
  metadata: z.object({ exit_code: z.number() }),
});

type ToolPayload = z.infer<typeof payloadSchema>;

interface ToolPartRow {
  id: number;
  message_id: number;
  kind: string;
  payload: string;
  tool_name: string | null;
  session_id: string;
  created_at: string;
}

interface MotifCluster {
  tool: string;
  signature: string;
  occurrences: number;
  sessions: Set<string>;
  days: string[];
  messageIds: number[];
}

export interface FailureMotif {
  schema: "remnic.failure-motif.v1";
  /** Stable for one tool and signature, so two exports can be compared. */
  motif_id: string;
  tool: string;
  signature: string;
  occurrences: number;
  sessions: number;
  /** UTC days. */
  first_seen: string | null;
  last_seen: string | null;
  /** The newest `lcm_messages.id` values. They find the full text in the same archive and mean nothing outside it. */
  message_ids: number[];
}

export interface FailureMotifOptions {
  /** Default 3. */
  minOccurrences?: number;
  /** Default 2. */
  minSessions?: number;
  /** More words and tool names that may be exported as they are, for example the name of your own test runner. */
  extraTerms?: readonly string[];
}

/**
 * Reduce one line of error text to its exportable words. Returns null when only common words are left, because a
 * signature such as `error in <*>` would group unrelated failures.
 */
export function failureSignature(line: string, extraTerms: ReadonlySet<string> = new Set()): string | null {
  const words: string[] = [];
  let specific = false;
  let previous = "";
  for (const raw of line.slice(0, MAX_LINE_CHARS).replace(TAG, " ").split(/\s+/)) {
    const token = raw.replace(EDGE_PUNCTUATION, "");
    if (token === "") continue;
    const lower = token.toLowerCase();
    let word = MASK;
    if (COMMON_WORDS.has(lower) || (NUMBERED_WORDS.has(previous) && /^\d{1,3}$/.test(token))) {
      word = lower;
    } else if (SPECIFIC_WORDS.has(lower) || extraTerms.has(lower)) {
      word = lower;
      specific = true;
    } else {
      const code = errorCode(token);
      if (code !== null) {
        word = code;
        specific = true;
      }
    }
    if (word !== MASK || words.at(-1) !== MASK) words.push(word);
    previous = lower;
  }
  return specific ? words.join(" ") : null;
}

function errorCode(token: string): string | null {
  if (ERROR_CODES.has(token) || /^TS\d{4,5}$/.test(token)) return token;
  const name = token.slice(token.lastIndexOf(".") + 1);
  if (!ERROR_CLASS.test(name) || !/(?:Error|Exception)$/.test(name)) return null;
  const parts = name.match(/[A-Z]+(?![a-z])|[A-Z][a-z]+/g) ?? [];
  const known = parts.every((part) => {
    const lower = part.toLowerCase();
    return COMMON_WORDS.has(lower) || SPECIFIC_WORDS.has(lower);
  });
  return known ? name : null;
}

function decode<T>(schema: z.ZodType<T>, text: string): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The line that describes a failed tool result, or null when the result is not marked as failed. Error-like text alone
 * does not count: a file read that contains `throw new Error` succeeded.
 */
function failureLine(payload: ToolPayload): string | null {
  const text = payload.output || payload.content || "";
  const codex = text.startsWith("{") ? decode(codexOutputSchema, text) : null;
  const header = EXIT_HEADER.exec(text.slice(0, EXIT_HEADER_CHARS));
  const exitCode = payload.exitCode ?? codex?.metadata.exit_code ?? (header ? Number(header[1]) : 0);
  const failed = payload.is_error ?? payload.isError ?? exitCode !== 0;
  if (!failed) return null;
  const lines = stripVTControlCharacters(codex?.output ?? text)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !HARNESS_LINE.test(line));
  return (
    lines.find((line) => ERROR_START.test(line)) ?? lines.find((line) => ERROR_HINT.test(line)) ?? lines[0] ?? null
  );
}

function exportedToolName(name: string | null, extraTerms: ReadonlySet<string>): string {
  if (name === null) return "unknown";
  const lower = name.toLowerCase();
  if (TOOL_NAMES.has(lower) || extraTerms.has(lower)) return lower;
  return lower.startsWith("mcp_") ? "mcp" : "other";
}

function threshold(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a whole number of at least 1`);
  }
  return value;
}

function parseExtraTerms(terms: readonly string[]): ReadonlySet<string> {
  for (const term of terms) {
    if (!/^\S{1,64}$/.test(term)) {
      throw new RangeError("each extraTerms entry must be one word of at most 64 characters");
    }
  }
  return new Set(terms.map((term) => term.toLowerCase()));
}

/**
 * Group the archive's failed tool results by tool and signature, most widespread first. Reads only, one page at a
 * time, and lets other work run between pages because an archive can hold millions of rows.
 */
export async function collectFailureMotifs(
  db: BetterSqlite3Database,
  options: FailureMotifOptions = {}
): Promise<FailureMotif[]> {
  const minOccurrences = threshold("minOccurrences", options.minOccurrences ?? 3);
  const minSessions = threshold("minSessions", options.minSessions ?? 2);
  const extraTerms = parseExtraTerms(options.extraTerms ?? []);

  const page = db.prepare(`
    SELECT p.id, p.message_id, p.kind, p.payload, p.tool_name, m.session_id, m.created_at
    FROM lcm_message_parts p JOIN lcm_messages m ON m.id = p.message_id
    WHERE p.id > ? AND p.id <= ? ORDER BY p.id LIMIT ${PAGE_ROWS}
  `);
  // SAFETY: an aggregate query returns exactly one row, and MAX(id) is null only when the table is empty.
  const newest = db.prepare("SELECT MAX(id) AS id FROM lcm_message_parts").get() as { id: number | null };
  const lastId = newest.id ?? 0;

  const clusters = new Map<string, MotifCluster>();
  // Most harnesses name the tool on the call and not on its result.
  const calledTools = new Map<string, string>();
  let afterId = 0;
  while (afterId < lastId) {
    // SAFETY: the selected columns are the ToolPartRow fields, with the types the LCM schema declares.
    const rows = page.all(afterId, lastId) as ToolPartRow[];
    for (const row of rows) addFailure(row, clusters, calledTools, extraTerms);
    if (rows.length < PAGE_ROWS) break;
    afterId = rows[rows.length - 1].id;
    await yieldToEventLoop();
  }

  return [...clusters.values()]
    .filter((cluster) => cluster.occurrences >= minOccurrences && cluster.sessions.size >= minSessions)
    .map(toMotif)
    .sort(
      (left, right) =>
        right.sessions - left.sessions ||
        right.occurrences - left.occurrences ||
        left.motif_id.localeCompare(right.motif_id)
    );
}

function addFailure(
  row: ToolPartRow,
  clusters: Map<string, MotifCluster>,
  calledTools: Map<string, string>,
  extraTerms: ReadonlySet<string>
): void {
  if (!TOOL_PART_KINDS.has(row.kind)) return;
  const payload = decode(payloadSchema, row.payload);
  if (payload === null) return;

  const callKey = JSON.stringify([row.session_id, payload.id ?? null]);
  const toolName = row.tool_name ?? payload.name ?? calledTools.get(callKey) ?? null;
  if (row.kind === "tool_result") calledTools.delete(callKey);
  else if (payload.id && toolName) calledTools.set(callKey, toolName);

  const line = failureLine(payload);
  const signature = line === null ? null : failureSignature(line, extraTerms);
  if (signature === null) return;

  const tool = exportedToolName(toolName, extraTerms);
  const clusterKey = JSON.stringify([tool, signature]);
  let cluster = clusters.get(clusterKey);
  if (cluster === undefined) {
    cluster = { tool, signature, occurrences: 0, sessions: new Set(), days: [], messageIds: [] };
    clusters.set(clusterKey, cluster);
  }
  cluster.occurrences += 1;
  cluster.sessions.add(row.session_id);
  const day = /^\d{4}-\d{2}-\d{2}/.exec(row.created_at)?.[0];
  if (day !== undefined && !cluster.days.includes(day)) cluster.days.push(day);
  if (cluster.messageIds.at(-1) !== row.message_id) cluster.messageIds.push(row.message_id);
  if (cluster.messageIds.length > MAX_MESSAGE_IDS) cluster.messageIds.shift();
}

function toMotif(cluster: MotifCluster): FailureMotif {
  const { tool, signature, occurrences } = cluster;
  const days = [...cluster.days].sort();
  return {
    schema: "remnic.failure-motif.v1",
    motif_id: createHash("sha256").update(JSON.stringify([tool, signature])).digest("hex").slice(0, 16),
    tool,
    signature,
    occurrences,
    sessions: cluster.sessions.size,
    first_seen: days[0] ?? null,
    last_seen: days.at(-1) ?? null,
    message_ids: cluster.messageIds,
  };
}

/** One JSON object per line. An empty list gives an empty string. */
export function formatFailureMotifs(motifs: readonly FailureMotif[]): string {
  return motifs.map((motif) => `${JSON.stringify(motif)}\n`).join("");
}
