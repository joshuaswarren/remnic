// Request/response schema validation for the Remnic HTTP API.
// Uses zod for runtime validation — returns structured 400 errors with
// field-level detail so consumers get clear feedback on malformed requests.

import { z } from "zod";
import { composeKnowledgeRecord, isComposedKnowledgeRecord, KnowledgeKindSchema } from "./knowledge-record.js";

import { EngramAccessInputError, rejectReservedArgumentKey } from "./access-errors.js";
import type { MemoryCategory } from "./types.js";
import {
  ACTION_CONFIDENCE_CONTEXT_READINESS,
  ACTION_CONFIDENCE_RISK_CATEGORIES,
  ACTION_CONFIDENCE_RULE_KINDS,
} from "./action-confidence.js";
import { isValidCapsuleSince } from "./transfer/capsule-export.js";
import { validateArchiveRelativePath } from "./transfer/fs-utils.js";
import { CAPSULE_ID_PATTERN } from "./transfer/types.js";
import {
  OFFLINE_SYNC_FILE_CONTENT_MAX_CHUNK_BYTES,
  OFFLINE_SYNC_MAX_MTIME_MS,
} from "./offline-sync.js";

// ---------------------------------------------------------------------------
// Error formatting
// ---------------------------------------------------------------------------

export interface SchemaValidationError {
  error: string;
  code: "validation_error";
  details: Array<{ field: string; message: string }>;
}

export function formatZodError(error: z.ZodError): SchemaValidationError {
  return {
    error: "request validation failed",
    code: "validation_error",
    details: error.issues.map((issue) => ({
      field: issue.path.join(".") || "(root)",
      message: issue.message,
    })),
  };
}

// ---------------------------------------------------------------------------
// Shared fields
// ---------------------------------------------------------------------------

const namespaceSchema = z.string().trim().max(256).optional();
const sessionKeySchema = z.string().trim().min(1).max(512).optional();
const idempotencyKeySchema = z.string().trim().min(1).max(256).optional();
const cwdSchema = z.string().trim().min(1, "cwd must be non-empty when provided").max(2048).optional();
const projectTagSchema = z
  .string()
  .trim()
  .min(1, "projectTag must be non-empty when provided")
  .max(256)
  .optional();
const deadlineMsSchema = z.number().finite().min(0).max(Number.MAX_SAFE_INTEGER).optional();
const dryRunSchema = z.boolean().optional();
const schemaVersionSchema = z.number().int().optional();
const timeZoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, "must be a valid IANA timezone");

// ---------------------------------------------------------------------------
// Recall
// ---------------------------------------------------------------------------

/**
 * Coding-agent context (issue #569). Optional payload that connectors may
 * ship with a recall request so the project/branch namespace overlay
 * applies to that recall. All fields are validated per CLAUDE.md #51 —
 * empty-string projectId / rootPath is rejected, not silently accepted.
 */
export const codingContextSchema = z
  .object({
    projectId: z.string().trim().min(1, "codingContext.projectId is required").max(128),
    branch: z.string().trim().max(256).nullable(),
    rootPath: z.string().trim().min(1, "codingContext.rootPath is required").max(1024),
    defaultBranch: z.string().trim().max(256).nullable(),
  })
  .nullable();

/**
 * Recall disclosure depth (issue #677).  Mirrors the `RecallDisclosure`
 * type in `types.ts` — keep these in sync.  Default-application happens
 * inside `EngramAccessService.recall()`; the schema only accepts/rejects.
 * Invalid values throw a structured 400 instead of silently defaulting,
 * per CLAUDE.md rule 51.
 */
export const recallDisclosureSchema = z.enum(["chunk", "section", "raw"]);

/**
 * Tag-match semantics (issue #689). `any` (default when `tags` is provided
 * and `tagMatch` is omitted) admits a result when it carries at least one
 * of the filter tags. `all` requires every filter tag to be present.
 * Schema rejects unknown values up front — never silently defaults
 * (CLAUDE.md rule 51).
 */
export const tagMatchSchema = z.enum(["any", "all"]);

/**
 * Per-recall QMD `query` tool options (issue #3433 plumbing). Matches
 * `SearchQueryOptions` in `search/port.ts`. QMD only honors `rerank: false`
 * on the wire (`--no-rerank` / MCP `rerank: false`); `rerank: true` is a no-op
 * when `qmdQueryRerankEnabled` is on.
 */
const recallStructuredSearchSchema = z.object({
  type: z.enum(["lex", "vec", "hyde"]),
  query: z.string().trim().min(1),
});

export const recallQmdSearchOptionsSchema = z
  .object({
    intent: z.string().trim().max(512).optional(),
    explain: z.boolean().optional(),
    candidateLimit: z.number().int().min(1).max(200).optional(),
    rerank: z.boolean().optional(),
    chunkStrategy: z.enum(["auto", "regex"]).optional(),
    structuredSearches: z.array(recallStructuredSearchSchema).max(10).optional(),
  })
  .strict();

export const recallRequestSchema = z.object({
  query: z.string().min(1, "query is required"),
  sessionKey: sessionKeySchema,
  namespace: namespaceSchema,
  topK: z.number().int().min(0).max(200).optional(),
  mode: z.enum(["auto", "no_recall", "minimal", "full", "graph_mode"]).optional(),
  includeDebug: z.boolean().optional(),
  idempotencyKey: idempotencyKeySchema,
  disclosure: recallDisclosureSchema.optional(),
  codingContext: codingContextSchema.optional(),
  /** Working directory for auto git-context resolution (issue #569). */
  cwd: cwdSchema,
  /**
   * Arbitrary project tag for non-git-based project scoping (issue #569).
   * Creates a coding context with `projectId: "tag:<projectTag>"`.
   */
  projectTag: projectTagSchema,
  /**
   * Historical recall pin (issue #680).  ISO 8601 timestamp.  The
   * schema only enforces the basic shape; the access service runs
   * `Date.parse` and emits a structured 400 on malformed input
   * (CLAUDE.md rule 51).
   */
  asOf: z.string().trim().min(1, "asOf must be a non-empty ISO 8601 timestamp").max(64).optional(),
  /**
   * Ingestion-rewind anchor.  ISO 8601 timestamp; drops every memory
   * whose `created` is after it — the checkpoint-replay corpus view.
   * Same boundary-validation contract as `asOf`.
   */
  asOfTs: z.string().trim().min(1, "asOfTs must be a non-empty ISO 8601 timestamp").max(64).optional(),
  /**
   * Free-form recall tag filter (issue #689). When provided, recall results
   * whose frontmatter `tags` do not match the filter are removed before the
   * response is returned. Comparison is case-sensitive exact match.
   */
  tags: z.array(z.string().trim().min(1).max(256)).max(50).optional(),
  /**
   * Match mode for `tags` (issue #689). Defaults to `"any"` when `tags` is
   * provided and `tagMatch` is omitted. Ignored when `tags` is absent.
   */
  tagMatch: tagMatchSchema.optional(),
  /**
   * Include graph edges below `graphTraversalConfidenceFloor` for diagnostic
   * recall traversal (issue #681). Defaults to false.
   */
  includeLowConfidence: z.boolean().optional(),
  /**
   * #1952 — per-call opt-in to state-aware recall views for this recall.
   * ORs with the `recallStateViews` config flag; a change-intent query
   * (e.g. "when did", "used to", "switched") is still required for any
   * effect, so this can never perturb ordinary recalls.
   */
  stateView: z.boolean().optional(),
  /** Per-call QCQ framing opt-in (Workbooks #273): query before and after the recalled context. */
  qcq: z.boolean().optional(),
  /**
   * Per-call PAWL holdout opt-in (Workbook #363): the share of injectable
   * `fact` memories withheld from this session, 0.10 to 0.15. Needs a
   * `sessionKey`; see `recall-holdout.ts`.
   */
  holdoutRate: z.number().min(0.1).max(0.15).optional(),
  /**
   * Per-call watercooler opt-in (G27): also report patterns that recur in
   * other projects the caller may already search. The recalled context and
   * results are unchanged; see `watercooler-recall.ts`.
   */
  watercooler: z.boolean().optional(),
  /** QMD search options for this recall only (`query` tool path). */
  searchOptions: recallQmdSearchOptionsSchema.optional(),
  /**
   * Client's own budget for this recall (issue #3499).  Epoch-sized values
   * are an absolute deadline; smaller values read as a relative budget —
   * the force-flush convention (issue #3140).  The daemon clamps its outer
   * deadline to the tighter of this and `recallOuterTimeoutMs`, so a client
   * whose hook dies sooner gets a degraded recall inside what remains
   * instead of an answer it can no longer use.
   */
  deadlineMs: deadlineMsSchema,
  /**
   * Caller-known recall trace ID (issue #3499).  When present it becomes
   * the recall's `traceId`, echoed on the response and the daemon's
   * request/timing lines, so a call that times out client-side can still
   * be matched to daemon logs without timestamp correlation.  Restricted
   * to word/colon/dot/hyphen characters because it lands in log lines.
   */
  traceId: z.string().min(1, "traceId is required").max(128).regex(/^[\w:.-]+$/, "traceId may only contain word characters, colon, dot and hyphen").optional(),
});

export const recallExplainRequestSchema = z.object({
  sessionKey: sessionKeySchema,
  namespace: namespaceSchema,
});

/**
 * Standalone "set coding context" request. Used by the HTTP endpoint
 * `POST /engram/v1/coding-context` and the MCP `remnic.set_coding_context`
 * tool (PR 7). `codingContext: null` clears the attached context.
 */
export const setCodingContextRequestSchema = z
  .object({
    sessionKey: z.string().trim().min(1, "sessionKey is required").max(512),
    codingContext: codingContextSchema.optional(),
    /**
     * Project tag shorthand for non-git-based project scoping. When
     * `codingContext` is omitted, this becomes
     * `{ projectId: "tag:<projectTag>", branch: null, rootPath: "tag:<projectTag>", defaultBranch: null }`.
     */
    projectTag: z.string().trim().min(1, "projectTag must be non-empty when provided").max(256).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.codingContext === undefined && value.projectTag === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "codingContext or projectTag is required",
        path: ["codingContext"],
      });
    }
  });

// ---------------------------------------------------------------------------
// Observe
// ---------------------------------------------------------------------------

const messageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().min(1, "message content must be non-empty"),
  sourceFormat: z
    .enum(["openai", "anthropic", "openclaw", "pi", "lossless-claw", "remnic"])
    .nullable()
    .optional(),
  rawContent: z.unknown().nullable().optional(),
  parts: z
    .array(
      z.object({
        ordinal: z.number().int().min(0).nullable().optional(),
        kind: z.enum([
          "text",
          "tool_call",
          "tool_result",
          "patch",
          "file_read",
          "file_write",
          "step_start",
          "step_finish",
          "snapshot",
          "retry",
        ]),
        payload: z.record(z.string(), z.unknown()),
        toolName: z.string().nullable().optional(),
        tool_name: z.string().nullable().optional(),
        filePath: z.string().nullable().optional(),
        file_path: z.string().nullable().optional(),
        createdAt: z.string().nullable().optional(),
        created_at: z.string().nullable().optional(),
      }),
    )
    .nullable()
    .optional(),
});

export const observeRequestSchema = z.object({
  sessionKey: z.string().trim().min(1, "sessionKey is required").max(512),
  messages: z.array(messageSchema).min(1, "messages must be a non-empty array"),
  namespace: namespaceSchema,
  skipExtraction: z.boolean().optional(),
  /**
   * Optional idempotency key for server-side dedup of retried observe POSTs
   * (issue #1649). A retry that reaches the daemon after the first attempt
   * already processed is replayed from cache instead of re-ingested. When the
   * key is reused with a DIFFERENT payload the request is rejected as a
   * conflict (same contract as memory_store/suggestion_submit).
   */
  idempotencyKey: idempotencyKeySchema,
  /** Working directory for auto git-context resolution (issue #569). */
  cwd: cwdSchema,
  /**
   * Arbitrary project tag for non-git-based project scoping (issue #569).
   * Creates a coding context with `projectId: "tag:<projectTag>"`.
   */
  projectTag: projectTagSchema,
});

// ---------------------------------------------------------------------------
// Deep recall (issue #2332)
// ---------------------------------------------------------------------------

export const deepRecallRequestSchema = z.object({
  query: z.string().trim().min(1, "query is required").max(2000),
  /** Optional policy-step ceiling; validated against the configured maximum in the service. */
  maxSteps: z.union([z.number().int().min(0), z.string()]).optional(),
  namespace: namespaceSchema,
  sessionKey: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Memory store / suggestion submit
// ---------------------------------------------------------------------------

const writeContentSchema = z.string().min(1, "content is required").max(50000);
// ---------------------------------------------------------------------------
// Category wire contract (issue #2829): truthful input/output modeling.
// ---------------------------------------------------------------------------

/** Canonical input spellings — exactly the `MemoryCategory` union. */
const MEMORY_CATEGORY_CANONICAL_INPUT = [
  "fact", "preference", "correction", "entity", "decision",
  "relationship", "principle", "commitment", "moment", "skill", "rule", "procedure",
  "reasoning_trace",
] as const satisfies readonly MemoryCategory[];

/**
 * Compatibility alias spellings admitted on input. The four project-shaped
 * categories fleet telemetry actually shows do not exist in the taxonomy;
 * they parse to the canonical "fact". Exact match only — no trimming, no
 * case folding, so near-misses like `projection` or `Project_State` reject
 * like any other invalid category, with the full valid list in the error.
 */
const MEMORY_CATEGORY_ALIAS_INPUT = [
  "project",
  "project_state",
  "project-state",
  "project_update",
] as const;

export type MemoryCategoryAlias = (typeof MEMORY_CATEGORY_ALIAS_INPUT)[number];

const MEMORY_CATEGORY_ALIAS_TO_CANONICAL: Readonly<
  Record<MemoryCategoryAlias, Extract<MemoryCategory, "fact">>
> = {
  project: "fact",
  project_state: "fact",
  "project-state": "fact",
  project_update: "fact",
};

export function isMemoryCategoryAlias(value: string): value is MemoryCategoryAlias {
  return Object.prototype.hasOwnProperty.call(MEMORY_CATEGORY_ALIAS_TO_CANONICAL, value);
}

/**
 * Canonical category for an accepted alias spelling; undefined for anything
 * else (canonical spellings and near-misses map to nothing). Service-boundary
 * consumers that receive `category` without a prior wire parse use this to
 * match the transport contract (#2962).
 */
export function canonicalCategoryForAlias(value: string): "fact" | undefined {
  return isMemoryCategoryAlias(value) ? MEMORY_CATEGORY_ALIAS_TO_CANONICAL[value] : undefined;
}

/** Coercion diagnostic for a write whose input category was a compat alias. */
export interface CategoryAliasCoercion {
  from: MemoryCategoryAlias;
  to: "fact";
}

/** Boundary-derived coercion note for a retained raw spelling. */
export function categoryAliasCoercion(rawCategory: string | undefined): CategoryAliasCoercion | undefined {
  return rawCategory !== undefined && isMemoryCategoryAlias(rawCategory)
    ? { from: rawCategory, to: "fact" }
    : undefined;
}

/**
 * Recover the retained alias spelling from a pre-parse raw envelope: the
 * `rawCategory` minted by a previous parse of the same schema (the HTTP/MCP
 * validate-then-dispatch double pass), or — for single-parse callers like the
 * CLI store command — the as-yet-untransformed alias still sitting on
 * `category` (issue #2889). A minted `rawCategory` always wins: it names the
 * spelling the transform actually canonicalized.
 */
export function retainedCategoryAlias(rawInput: unknown): MemoryCategoryAlias | undefined {
  if (!rawInput || typeof rawInput !== "object") return undefined;
  const envelope = rawInput as Record<string, unknown>;
  const minted = envelope.rawCategory;
  if (typeof minted === "string" && isMemoryCategoryAlias(minted)) return minted;
  const category = envelope.category;
  return typeof category === "string" && isMemoryCategoryAlias(category) ? category : undefined;
}

/**
 * An idempotent replay returns the FIRST request's stored response, whose
 * coercion note names that request's spelling. Rewrite the note from the
 * CURRENT request's retained spelling so every response identifies what its
 * caller actually sent; the stored idempotent result is reused untouched.
 */
export function reapplyCategoryCoercion<T extends object>(
  response: T,
  categoryCoercion: CategoryAliasCoercion | undefined,
): T & { categoryCoercion?: CategoryAliasCoercion } {
  const restamped: T & { categoryCoercion?: CategoryAliasCoercion } = { ...response };
  if (categoryCoercion !== undefined) {
    restamped.categoryCoercion = categoryCoercion;
  } else {
    delete restamped.categoryCoercion;
  }
  return restamped;
}

const categoryWireSchema = z.enum(
  [...MEMORY_CATEGORY_CANONICAL_INPUT, ...MEMORY_CATEGORY_ALIAS_INPUT],
  {
    error: `category must be one of: ${[...MEMORY_CATEGORY_CANONICAL_INPUT, ...MEMORY_CATEGORY_ALIAS_INPUT].join(", ")}; for project state/facts use "fact"`,
  },
);

const confidenceSchema = z.number().min(0).max(1).optional();
const tagsSchema = z.array(z.string().max(256)).max(50).optional();
const entityRefSchema = z.string().trim().max(512).optional();
const ttlSchema = z.string().trim().max(128).optional();
const sourceReasonSchema = z.string().trim().max(2000).optional();

const memoryStoreRequestFields = z.object({
  schemaVersion: schemaVersionSchema,
  idempotencyKey: idempotencyKeySchema,
  dryRun: dryRunSchema,
  sessionKey: sessionKeySchema,
  content: writeContentSchema,
  category: categoryWireSchema.optional(),
  confidence: confidenceSchema,
  namespace: namespaceSchema,
  tags: tagsSchema,
  entityRef: entityRefSchema,
  ttl: ttlSchema,
  sourceReason: sourceReasonSchema,
  // A knowledge record (knowledge-record.ts): `content` is the claim, and
  // `evidence` says how it was confirmed or ruled out.
  knowledge: KnowledgeKindSchema.optional(),
  evidence: z.string().trim().min(1, "evidence must not be empty").max(2000).optional(),
  // Git/project context for project-scoped writes (#1434). When no explicit
  // `namespace` is given, these route the write to the same project namespace
  // recall/observe resolve from `cwd`/`projectTag` (issue #569, rule 42). Also
  // lets MCP clients that auto-inject `cwd` (e.g. Pi MCPorter) call write tools.
  cwd: cwdSchema,
  projectTag: projectTagSchema,
}).superRefine((request, ctx) => {
  const refuse = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  if (request.knowledge && !request.evidence) {
    refuse("evidence", `knowledge "${request.knowledge}" needs evidence: how the claim was confirmed or ruled out`);
  }
  if (request.evidence && !request.knowledge) {
    refuse("knowledge", 'evidence needs knowledge: "know_fact" or "know_fail"');
  }
  // `writeContentSchema` allows whitespace-only text. Folding would trim it away
  // and the boundary's second parse would then reject the empty claim as a bare
  // reserved tag. Refuse the raw write here, before the transform, for both kinds.
  if (request.knowledge && request.content.replace(/\s+/g, " ").trim() === "") {
    refuse("content", `knowledge "${request.knowledge}" needs a non-empty claim`);
  }
  // Readers trust these tags, so only a complete record of that kind may carry one —
  // either a raw knowledge+evidence write or the folded record the boundary re-parses.
  // The folded exception applies only when `knowledge` is absent: an explicit
  // kind always tags its own kind, never a conflicting one.
  if (
    KnowledgeKindSchema.options.some(
      (kind) =>
        request.tags?.includes(kind) &&
        kind !== request.knowledge &&
        (request.knowledge !== undefined || !isComposedKnowledgeRecord(kind, request.content)),
    )
  ) {
    refuse("tags", "know_fact and know_fail are reserved tags: they are set by a matching knowledge value with evidence");
  }
});

/**
 * Parsed memory-store request (issue #2829): the category transform maps
 * compat aliases to the canonical "fact" DURING parsing, so the output type
 * stays the finite `MemoryCategory` union — never an alias spelling. The raw
 * spelling travels separately on `rawCategory`, minted only by the transform
 * (zod strips it from client bodies), for the write surface's coercion note
 * and idempotent-replay rebuild.
 */
export type MemoryStoreParsedRequest = Omit<z.infer<typeof memoryStoreRequestFields>, "category" | "knowledge" | "evidence"> & {
  category?: MemoryCategory;
  rawCategory?: MemoryCategoryAlias;
};

export const memoryStoreRequestSchema = memoryStoreRequestFields.transform(
  ({ knowledge, evidence, ...fields }): MemoryStoreParsedRequest => {
    // Folded into the text and tags here, once, so that every later step (dedup,
    // idempotency, secret scan, review queue) sees the record as it is stored.
    const request =
      knowledge && evidence
        ? { ...fields, ...composeKnowledgeRecord({ kind: knowledge, claim: fields.content, evidence, tags: fields.tags }) }
        : fields;
    if (request.category === undefined || !isMemoryCategoryAlias(request.category)) {
      // Spread so the narrowed canonical category, not the wide wire union,
      // becomes the output type.
      return { ...request, category: request.category };
    }
    return {
      ...request,
      category: MEMORY_CATEGORY_ALIAS_TO_CANONICAL[request.category],
      rawCategory: request.category,
    };
  },
);

export const suggestionSubmitRequestSchema = memoryStoreRequestSchema;

// ---------------------------------------------------------------------------
// Review disposition
// ---------------------------------------------------------------------------

export const reviewDispositionRequestSchema = z.object({
  memoryId: z.string().trim().min(1, "memoryId is required"),
  status: z.enum([
    "active", "pending_review", "quarantined", "rejected", "superseded", "archived",
  ]),
  reasonCode: z.string().trim().min(1, "reasonCode is required"),
  namespace: namespaceSchema,
});

// ---------------------------------------------------------------------------
// Trust-zone promote
// ---------------------------------------------------------------------------

export const trustZonePromoteRequestSchema = z.object({
  recordId: z.string().trim().min(1, "recordId is required"),
  targetZone: z.enum(["working", "trusted"], {
    error: "targetZone must be 'working' or 'trusted'",
  }),
  promotionReason: z.string().trim().min(1, "promotionReason is required"),
  recordedAt: z.string().trim().optional(),
  summary: z.string().trim().max(5000).optional(),
  dryRun: dryRunSchema,
  namespace: namespaceSchema,
});

// ---------------------------------------------------------------------------
// Trust-zone demo-seed
// ---------------------------------------------------------------------------

export const trustZoneDemoSeedRequestSchema = z.object({
  scenario: z.string().trim().max(256).optional(),
  recordedAt: z.string().trim().optional(),
  dryRun: dryRunSchema,
  namespace: namespaceSchema,
});

// ---------------------------------------------------------------------------
// LCM search
// ---------------------------------------------------------------------------

export const lcmSearchRequestSchema = z.object({
  query: z.string().min(1, "query is required"),
  sessionKey: sessionKeySchema,
  sessionPrefix: z.string().trim().min(1).max(512).optional(),
  namespace: namespaceSchema,
  limit: z.number().int().min(1).max(100).optional(),
});

export const lcmCompactionFlushRequestSchema = z
  .object({
    sessionKey: z.string().trim().min(1, "sessionKey is required").max(512),
    namespace: namespaceSchema,
    cwd: cwdSchema,
    projectTag: projectTagSchema,
    /**
     * Optional multi-namespace flush used by delegate lifecycle replay. The
     * server handles the whole list as one quota-counted write.
     */
    namespaces: z.array(z.string().trim().max(256)).min(1).max(64).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.namespace !== undefined && value.namespaces !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "namespace and namespaces are mutually exclusive",
        path: ["namespaces"],
      });
    }
    if (
      value.namespaces !== undefined &&
      new Set(value.namespaces).size !== value.namespaces.length
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "namespaces must not contain duplicates",
        path: ["namespaces"],
      });
    }
  });

export const extractionForceFlushRequestSchema = z.object({
  sessionKey: z.string().trim().min(1, "sessionKey is required").max(512),
  namespace: namespaceSchema,
  cwd: cwdSchema,
  projectTag: projectTagSchema,
  deadlineMs: deadlineMsSchema,
});

export const lcmCompactionRecordRequestSchema = z.object({
  sessionKey: z.string().trim().min(1, "sessionKey is required").max(512),
  namespace: namespaceSchema,
  tokensBefore: z.number().int().min(0, "tokensBefore must be a non-negative integer"),
  tokensAfter: z.number().int().min(0, "tokensAfter must be a non-negative integer"),
});

// ---------------------------------------------------------------------------
// Day summary
// ---------------------------------------------------------------------------

export const daySummaryRequestSchema = z.object({
  memories: z.string().max(100000).optional(),
  includeLocation: z.boolean().optional(),
  sessionKey: sessionKeySchema,
  namespace: namespaceSchema,
  timeZone: timeZoneSchema.optional(),
});

// ---------------------------------------------------------------------------
// Capsule export
// ---------------------------------------------------------------------------

const capsuleTopLevelSegmentSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (value) => !value.includes("/") && !value.includes("\\"),
    "must be a top-level directory name without path separators",
  );

const capsulePeerIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine(
    (value) => value !== "." && value !== ".." && !value.includes("/") && !value.includes("\\"),
    "must be a plain peer id without path separators",
  );

const capsuleIsoSinceSchema = z
  .string()
  .trim()
  .min(1, "since must be a non-empty ISO 8601 timestamp")
  .max(128)
  .refine(
    isValidCapsuleSince,
    "since must be a valid ISO 8601 timestamp with no calendar overflow",
  );

export const capsuleExportRequestSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "name is required")
      .max(64, "name must be 64 characters or fewer")
      .regex(
        CAPSULE_ID_PATTERN,
        "name must be alphanumeric with single dashes (no spaces, no leading/trailing dashes)",
      ),
    namespace: namespaceSchema,
    since: capsuleIsoSinceSchema.optional(),
    includeKinds: z.array(capsuleTopLevelSegmentSchema).max(50).optional(),
    peerIds: z.array(capsulePeerIdSchema).max(100).optional(),
    includeTranscripts: z.boolean().optional(),
    encrypt: z.boolean().optional(),
  });

export const capsuleImportRequestSchema = z
  .object({
    archivePath: z.string().trim().min(1, "archivePath is required").max(4096),
    namespace: namespaceSchema,
    mode: z.enum(["skip", "overwrite", "fork"]).optional(),
    passphrase: z.string().min(1, "passphrase must not be empty").max(4096).optional(),
  });

export const capsuleListRequestSchema = z
  .object({
    namespace: namespaceSchema,
    sessionKey: sessionKeySchema,
  });

// ---------------------------------------------------------------------------
// Offline sync
// ---------------------------------------------------------------------------

function isValidOfflineSyncPath(value: string): boolean {
  try {
    validateArchiveRelativePath(value, "path");
    return true;
  } catch {
    return false;
  }
}

const offlineSyncPathSchema = z
  .string()
  .trim()
  .min(1, "path must be non-empty")
  .max(4096)
  .refine(
    isValidOfflineSyncPath,
    "path must be a POSIX relative path without unsafe segments",
  );

const offlineSyncFileStateSchema = z.object({
  path: offlineSyncPathSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/i, "sha256 must be a 64-character hex digest"),
  bytes: z.number().int().min(0),
  mtimeMs: z.number().finite().min(0).max(OFFLINE_SYNC_MAX_MTIME_MS),
});

const offlineSyncBaseCapturedAtSchema = z
  .string()
  .trim()
  .min(1, "baseCapturedAt must be non-empty when provided")
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)), {
    message: "baseCapturedAt must be a valid ISO 8601 timestamp",
  });

export const offlineSyncSnapshotRequestSchema = z.object({
  namespace: namespaceSchema,
  includeTranscripts: z.boolean().optional(),
  includeContent: z.boolean().optional(),
  baseCapturedAt: offlineSyncBaseCapturedAtSchema.optional(),
  baseFiles: z
    .array(offlineSyncFileStateSchema)
    .max(300_000, "baseFiles must contain 300000 or fewer entries")
    .optional(),
});

export const offlineSyncApplyRequestSchema = z.object({
  namespace: namespaceSchema,
  // zod 4: refine messages cannot override its synthesized nonoptional check,
  // so presence is enforced on the field itself.
  changeset: z.custom<unknown>((value) => value !== undefined && value !== null, "changeset is required"),
  returnCurrentFiles: z.boolean().optional(),
});

export const offlineSyncFilesRequestSchema = z.object({
  namespace: namespaceSchema,
  includeTranscripts: z.boolean().optional(),
  paths: z
    .array(offlineSyncPathSchema)
    .max(5000, "paths must contain 5000 or fewer entries"),
});

export const offlineSyncFileContentRequestSchema = z.object({
  namespace: namespaceSchema,
  includeTranscripts: z.boolean().optional(),
  path: offlineSyncPathSchema,
  offset: z.number().int().min(0).optional(),
  length: z.number().int().min(1).max(OFFLINE_SYNC_FILE_CONTENT_MAX_CHUNK_BYTES).optional(),
});

// ---------------------------------------------------------------------------
// Action confidence
// ---------------------------------------------------------------------------

// Outer .optional() keeps the inferred property optional: a transform-typed
// property becomes required-with-undefined under zod 4 inference, breaking
// object literals that legitimately omit the key.
const nullableOptional = <T extends z.ZodTypeAny>(schema: T) =>
  schema.nullable().transform((value) => value ?? undefined).optional();

const actionConfidenceRuleSchema = z
  .object({
    kind: z.enum(ACTION_CONFIDENCE_RULE_KINDS),
    description: nullableOptional(z.string().trim().min(1).max(2000)),
    matched: nullableOptional(z.boolean()),
  })
  .strict();

const actionConfidenceMemorySchema = z
  .object({
    source: nullableOptional(z.string().trim().min(1).max(256)),
    created: nullableOptional(z.string().trim().min(1).max(128)),
    updated: nullableOptional(z.string().trim().min(1).max(128)),
    scope: nullableOptional(z.string().trim().min(1).max(512)),
    userContextScopes: nullableOptional(z.array(z.string().trim().min(1).max(128)).max(50)),
    retrievalReason: nullableOptional(z.string().trim().min(1).max(2000)),
    confidence: nullableOptional(z.number().min(0).max(1)),
    stale: nullableOptional(z.boolean()),
    corrected: nullableOptional(z.boolean()),
    correctionState: nullableOptional(z.enum(["none", "correction", "superseded", "disputed", "forgotten"])),
    safeToUse: nullableOptional(z.boolean()),
    safety: nullableOptional(z.enum(["safe", "requires-review", "blocked"])),
    safetyReasons: nullableOptional(z.array(z.string().trim().min(1).max(1000)).max(50)),
  })
  .strict();

export const actionConfidenceRequestSchema = z
  .object({
    intendedAction: nullableOptional(z.string().trim().min(1).max(1000)),
    confidence: nullableOptional(z.number().min(0).max(1)),
    risk: nullableOptional(z.enum(ACTION_CONFIDENCE_RISK_CATEGORIES)),
    contextReadiness: nullableOptional(z.enum(ACTION_CONFIDENCE_CONTEXT_READINESS)),
    currentContextScopes: nullableOptional(z.array(z.string().trim().min(1).max(128)).max(50)),
    userRules: nullableOptional(z.array(actionConfidenceRuleSchema).max(100)),
    retrievedMemories: nullableOptional(z.array(actionConfidenceMemorySchema).max(200)),
  })
  .strict();

// ---------------------------------------------------------------------------
// Inferred types
// ---------------------------------------------------------------------------

export type RecallRequest = z.infer<typeof recallRequestSchema>;
export type RecallExplainRequest = z.infer<typeof recallExplainRequestSchema>;
export type SetCodingContextRequest = z.infer<typeof setCodingContextRequestSchema>;
export type ObserveRequest = z.infer<typeof observeRequestSchema>;
export type MemoryStoreRequest = z.infer<typeof memoryStoreRequestSchema>;
export type SuggestionSubmitRequest = z.infer<typeof suggestionSubmitRequestSchema>;
export type ReviewDispositionRequest = z.infer<typeof reviewDispositionRequestSchema>;
export type TrustZonePromoteRequest = z.infer<typeof trustZonePromoteRequestSchema>;
export type TrustZoneDemoSeedRequest = z.infer<typeof trustZoneDemoSeedRequestSchema>;
export type LcmSearchRequest = z.infer<typeof lcmSearchRequestSchema>;
export type LcmCompactionFlushRequest = z.infer<typeof lcmCompactionFlushRequestSchema>;
export type ExtractionForceFlushRequest = z.infer<typeof extractionForceFlushRequestSchema>;
export type LcmCompactionRecordRequest = z.infer<typeof lcmCompactionRecordRequestSchema>;
export type DaySummaryRequest = z.infer<typeof daySummaryRequestSchema>;
export type CapsuleExportRequest = z.infer<typeof capsuleExportRequestSchema>;
export type CapsuleImportRequest = z.infer<typeof capsuleImportRequestSchema>;
export type CapsuleListRequest = z.infer<typeof capsuleListRequestSchema>;
export type OfflineSyncApplyRequest = z.infer<typeof offlineSyncApplyRequestSchema>;
export type OfflineSyncSnapshotRequest = z.infer<typeof offlineSyncSnapshotRequestSchema>;
export type OfflineSyncFilesRequest = z.infer<typeof offlineSyncFilesRequestSchema>;
export type OfflineSyncFileContentRequest = z.infer<typeof offlineSyncFileContentRequestSchema>;
export type ActionConfidenceRequest = z.infer<typeof actionConfidenceRequestSchema>;

// ---------------------------------------------------------------------------
// Validation helper
// ---------------------------------------------------------------------------

export type SchemaName =
  | "recall"
  | "recallExplain"
  | "setCodingContext"
  | "observe"
  | "memoryStore"
  | "suggestionSubmit"
  | "reviewDisposition"
  | "trustZonePromote"
  | "trustZoneDemoSeed"
  | "lcmSearch"
  | "lcmCompactionFlush"
  | "extractionForceFlush"
  | "lcmCompactionRecord"
  | "daySummary"
  | "capsuleExport"
  | "capsuleImport"
  | "capsuleList"
  | "offlineSyncSnapshot"
  | "offlineSyncFiles"
  | "offlineSyncFileContent"
  | "offlineSyncApply"
  | "actionConfidence";

export type SchemaTypeFor<N extends SchemaName> =
  N extends "recall" ? RecallRequest
  : N extends "recallExplain" ? RecallExplainRequest
  : N extends "setCodingContext" ? SetCodingContextRequest
  : N extends "observe" ? ObserveRequest
  : N extends "memoryStore" ? MemoryStoreRequest
  : N extends "suggestionSubmit" ? SuggestionSubmitRequest
  : N extends "reviewDisposition" ? ReviewDispositionRequest
  : N extends "trustZonePromote" ? TrustZonePromoteRequest
  : N extends "trustZoneDemoSeed" ? TrustZoneDemoSeedRequest
  : N extends "lcmSearch" ? LcmSearchRequest
  : N extends "lcmCompactionFlush" ? LcmCompactionFlushRequest
  : N extends "extractionForceFlush" ? ExtractionForceFlushRequest
  : N extends "lcmCompactionRecord" ? LcmCompactionRecordRequest
  : N extends "daySummary" ? DaySummaryRequest
  : N extends "capsuleExport" ? CapsuleExportRequest
  : N extends "capsuleImport" ? CapsuleImportRequest
  : N extends "capsuleList" ? CapsuleListRequest
  : N extends "offlineSyncSnapshot" ? OfflineSyncSnapshotRequest
  : N extends "offlineSyncFiles" ? OfflineSyncFilesRequest
  : N extends "offlineSyncFileContent" ? OfflineSyncFileContentRequest
  : N extends "offlineSyncApply" ? OfflineSyncApplyRequest
  : N extends "actionConfidence" ? ActionConfidenceRequest
  : never;

const schemas: Record<SchemaName, z.ZodTypeAny> = {
  recall: recallRequestSchema,
  recallExplain: recallExplainRequestSchema,
  setCodingContext: setCodingContextRequestSchema,
  observe: observeRequestSchema,
  memoryStore: memoryStoreRequestSchema,
  suggestionSubmit: suggestionSubmitRequestSchema,
  reviewDisposition: reviewDispositionRequestSchema,
  trustZonePromote: trustZonePromoteRequestSchema,
  trustZoneDemoSeed: trustZoneDemoSeedRequestSchema,
  lcmSearch: lcmSearchRequestSchema,
  lcmCompactionFlush: lcmCompactionFlushRequestSchema,
  extractionForceFlush: extractionForceFlushRequestSchema,
  lcmCompactionRecord: lcmCompactionRecordRequestSchema,
  daySummary: daySummaryRequestSchema,
  capsuleExport: capsuleExportRequestSchema,
  capsuleImport: capsuleImportRequestSchema,
  capsuleList: capsuleListRequestSchema,
  offlineSyncSnapshot: offlineSyncSnapshotRequestSchema,
  offlineSyncFiles: offlineSyncFilesRequestSchema,
  offlineSyncFileContent: offlineSyncFileContentRequestSchema,
  offlineSyncApply: offlineSyncApplyRequestSchema,
  actionConfidence: actionConfidenceRequestSchema,
};

/**
 * Validate a request body against the named schema.
 * Returns `{ success: true, data }` on pass or
 * `{ success: false, error }` on failure with field-level detail.
 */
export function validateRequest<T = unknown>(
  schemaName: SchemaName,
  body: unknown,
): { success: true; data: T } | { success: false; error: SchemaValidationError } {
  const schema = schemas[schemaName];
  if (!schema) {
    return {
      success: false,
      error: {
        error: `unknown schema: ${schemaName}`,
        code: "validation_error",
        details: [],
      },
    };
  }
  let parseResult: z.ZodSafeParseResult<unknown>;
  try {
    parseResult = schema.safeParse(stripNullsExceptCodingContext(body));
  } catch (error) {
    // A reserved argument key (__proto__/constructor/prototype, issue #3225
    // B1) is an ordinary client input fault: return the same documented
    // failure shape a failed parse returns instead of throwing past the
    // callers. Anything else keeps propagating.
    if (error instanceof EngramAccessInputError) {
      return {
        success: false,
        error: {
          error: "request validation failed",
          code: "validation_error",
          details: [{ field: "(root)", message: error.message }],
        },
      };
    }
    throw error;
  }
  if (parseResult.success) {
    // SAFETY: T is the type each caller associates with schemaName, and the
    // schema registered under schemaName is that type's canonical parser.
    return { success: true, data: parseResult.data as T };
  }
  return { success: false, error: formatZodError(parseResult.error) };
}

function stripNullsExceptCodingContext(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  // Object.create(null): a plain {} lets a copied own `__proto__` member
  // invoke the prototype setter, so an inherited field could reach the wire
  // schema parse (issue #3225 B1).
  const cleaned = Object.create(null);
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    rejectReservedArgumentKey(key);
    if (value === null && key !== "codingContext") continue;
    cleaned[key] = value;
  }
  return cleaned;
}

