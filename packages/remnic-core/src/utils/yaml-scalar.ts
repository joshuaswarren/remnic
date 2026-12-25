/**
 * Decode a YAML double-quoted scalar: strip surrounding quotes and decode
 * JSON escape sequences. Used for fields that may be quoted at serialization
 * time to prevent frontmatter injection (e.g. sourceConnector).
 * Only double-quoted (JSON-compatible) values are decoded — the serializer
 * never emits single-quoted scalars.
 */
export function decodeYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const decoded = JSON.parse(trimmed);
      if (typeof decoded === "string") return decoded;
    } catch {
      // Fall through to strip quotes if JSON.parse fails
    }
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Decode a YAML-quoted timestamp scalar: double-quoted via decodeYamlScalar
 * (JSON escapes), single-quoted by stripping the pair and `''` escapes.
 * External emitters may quote `created`/`updated`; a quoted value fed to
 * Date.parse yields NaN, so timestamp fallbacks must decode first.
 */
export function decodeTimestampScalar(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const decoded = decodeYamlScalar(value);
  if (decoded.length >= 2 && decoded.startsWith("'") && decoded.endsWith("'")) {
    return decoded.slice(1, -1).replace(/''/g, "'");
  }
  return decoded;
}
