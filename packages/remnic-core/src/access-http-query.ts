import { isValidNamespaceValue } from "./access-token-capabilities.js";
import { EngramAccessInputError } from "./access-service.js";
import { isNamespaceKind, type NamespaceKind } from "./namespaces/catalog.js";

/** Optional string field from a JSON body: absent/null/"" → undefined. */
export function optionalQueryString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new EngramAccessInputError(`${label} must be a string (got ${JSON.stringify(value)})`);
  }
  return value;
}

/** Optional non-empty query param: null/"" → undefined. */
export function nonEmptyQueryParam(value: string | null): string | undefined {
  return value !== null && value.length > 0 ? value : undefined;
}

/** Optional positive-integer query param; rejects invalid values. */
export function positiveIntQueryParam(value: string | null, label: string): number | undefined {
  if (value === null || value.length === 0) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isInteger(parsed)) {
    throw new EngramAccessInputError(`${label} expects a positive integer`);
  }
  return parsed;
}

/** Optional namespace-kind query param; rejects dead or unknown kinds. */
export function optionalNamespaceKindQueryParam(value: string | null): NamespaceKind | undefined {
  if (value === null || value.length === 0) return undefined;
  if (!isNamespaceKind(value)) {
    throw new EngramAccessInputError(
      "kind must be one of: default, shared, project, branch, team-project, explicit",
    );
  }
  return value;
}

/** Match MCP dispatch: an explicit argument, even a malformed one, prevents injection. */
export function genericMcpNamespace(
  header: string | string[],
  args: unknown,
  explicit: string | undefined,
): string {
  const hasArgument = Object.hasOwn(args ?? {}, "namespace");
  const target = hasArgument ? explicit : header;
  // Node joins repeated custom headers with commas. Reject ambiguous defaults.
  if (!isValidNamespaceValue(target) || (!hasArgument && target.includes(","))) {
    throw new EngramAccessInputError("invalid MCP namespace");
  }
  return target;
}
