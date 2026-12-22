/**
 * Opt-in QCQ recall framing (Workbooks #273; arXiv:2612.20740 §5.1 reports
 * +4.1 pts on 128K RULER): the query is stated BEFORE the recalled context
 * and again AFTER it, so a long context block cannot bury the question.
 *
 * Default framing is unchanged — the shape only applies when the caller opts
 * in per call (`qcq: true` on `recall` over MCP or HTTP, or on `deep_recall`
 * over MCP), and only when a query is present. The recall budget bounds the
 * recalled context; the two query copies the caller asked for come on top.
 */
export type RecallFraming = "default" | "qcq";

export const QCQ_QUERY_HEADING = "### Query";
export const QCQ_CONTEXT_HEADING = "### Context";

/** Per-call opt-in: only an explicit `true` enables the framing. */
export function resolveRecallFraming(requested: boolean | undefined): RecallFraming {
  return requested === true ? "qcq" : "default";
}

/**
 * Wrap `body` in the QCQ shape. Returns `body` unchanged for the default
 * framing, an empty body, or a missing query — QCQ without a query is not
 * QCQ, and an empty context must stay empty.
 */
export function applyRecallFraming(
  body: string,
  framing: RecallFraming,
  query?: string,
): string {
  const trimmedQuery = query?.trim() ?? "";
  if (framing !== "qcq" || body.length === 0 || trimmedQuery.length === 0) return body;
  return [
    QCQ_QUERY_HEADING,
    "",
    trimmedQuery,
    "",
    QCQ_CONTEXT_HEADING,
    "",
    body,
    "",
    QCQ_QUERY_HEADING,
    "",
    trimmedQuery,
  ].join("\n");
}
