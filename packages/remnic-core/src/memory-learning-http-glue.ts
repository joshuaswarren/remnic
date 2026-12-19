/**
 * HTTP glue for immediate learning signals (`memory_outcome` and
 * `memory_feedback`), keeping `access-http.ts` at its structural ceiling.
 *
 * Each route carries its literal `enforceTokenOp("<op>")` boundary-dispatch
 * marker so `access-surface-catalog.test.ts` can verify dispatch statically.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import { EngramAccessInputError } from "./access-errors.js";
import type { EngramAccessService } from "./access-service.js";

type MemoryLearningPayload =
  | Awaited<ReturnType<EngramAccessService["memoryOutcome"]>>
  | Awaited<ReturnType<EngramAccessService["memoryFeedback"]>>;
type RespondJson = (res: ServerResponse, status: number, payload: MemoryLearningPayload) => void;
type ReadJsonBody = (req: IncomingMessage) => Promise<Parameters<typeof outcomeBodySchema.safeParse>[0]>;

type ScopeFor = (
  bodyNamespace?: string,
  bodySessionKey?: string,
) => { namespace?: string; sessionKey?: string; authenticatedPrincipal?: string };

export interface MemoryLearningMutationHooks {
  enforceQuota: () => void;
  recordHit: () => void;
  runDurableMutation: <T>(fn: () => Promise<T>) => Promise<T>;
}

const outcomeBodySchema = z.object({
  memoryId: z.string().optional(),
  outcome: z.enum(["success", "failure"]),
  reason: z.string().optional(),
  lesson: z.string().optional(),
  namespace: z.string().optional(),
  sessionKey: z.string().optional(),
  timestamp: z.string().optional(),
});

const feedbackBodySchema = z.object({
  memoryId: z.string().trim().min(1),
  vote: z.enum(["up", "down"]),
  note: z.string().optional(),
  namespace: z.string().optional(),
  sessionKey: z.string().optional(),
});

function nonEmpty(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

export async function maybeRespondMemoryLearning(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string | undefined,
  enforceTokenOp: (op: "memory_outcome" | "memory_feedback") => void,
  respondJson: RespondJson,
  readJsonBody: ReadJsonBody,
  service: EngramAccessService,
  scopeFor: ScopeFor,
  hooks: MemoryLearningMutationHooks,
): Promise<boolean> {
  if (
    method === "POST" &&
    (pathname === "/engram/v1/memories/outcome" || pathname === "/remnic/v1/memories/outcome")
  ) {
    enforceTokenOp("memory_outcome");
    const parsed = outcomeBodySchema.safeParse(await readJsonBody(req));
    if (!parsed.success) {
      throw new EngramAccessInputError(
        `memory_outcome: invalid body (${parsed.error.issues[0]?.message ?? "validation failed"})`,
      );
    }
    const body = parsed.data;
    const scope = scopeFor(nonEmpty(body.namespace), nonEmpty(body.sessionKey));
    hooks.enforceQuota();
    const result = await hooks.runDurableMutation(() =>
      service.memoryOutcome({
        memoryId: body.memoryId ?? "",
        outcome: body.outcome,
        reason: nonEmpty(body.reason),
        lesson: nonEmpty(body.lesson),
        namespace: scope.namespace,
        sessionKey: scope.sessionKey,
        principal: scope.authenticatedPrincipal,
        timestamp: nonEmpty(body.timestamp),
      }),
    );
    if (result.ok || Boolean(result.promotedRuleId)) {
      hooks.recordHit();
    }
    respondJson(res, 200, result);
    return true;
  }

  if (
    method === "POST" &&
    (pathname === "/engram/v1/memories/feedback" || pathname === "/remnic/v1/memories/feedback")
  ) {
    enforceTokenOp("memory_feedback");
    const parsed = feedbackBodySchema.safeParse(await readJsonBody(req));
    if (!parsed.success) {
      throw new EngramAccessInputError(
        `memory_feedback: invalid body (${parsed.error.issues[0]?.message ?? "validation failed"})`,
      );
    }
    const body = parsed.data;
    const scope = scopeFor(nonEmpty(body.namespace), nonEmpty(body.sessionKey));
    hooks.enforceQuota();
    const result = await hooks.runDurableMutation(() =>
      service.memoryFeedback({
        memoryId: body.memoryId,
        vote: body.vote,
        note: nonEmpty(body.note),
        namespace: scope.namespace,
        sessionKey: scope.sessionKey,
        principal: scope.authenticatedPrincipal,
      }),
    );
    if (result.recorded || Boolean(result.promotedRuleId)) {
      hooks.recordHit();
    }
    respondJson(res, 200, result);
    return true;
  }

  return false;
}
