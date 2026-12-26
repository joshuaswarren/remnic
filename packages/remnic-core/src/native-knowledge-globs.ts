const MAX_COMPILED_GLOB_LISTS = 128;
const compiledLists = new Map<string, readonly RegExp[]>();

export function globToRegExp(glob: string): RegExp {
  let regex = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    const next = glob[index + 1];
    if (char === "*") {
      if (next === "*") {
        if (glob[index + 2] === "/") {
          regex += "(?:.*/)?";
          index += 2;
        } else {
          regex += ".*";
          index += 1;
        }
      } else {
        regex += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      regex += ".";
      continue;
    }
    if (char === "/") {
      regex += "/";
      continue;
    }
    regex += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  regex += "$";
  return new RegExp(regex);
}

/** Reuse the compiled list across equal config values, not array identities. */
export function compileGlobs(patterns: readonly string[]): readonly RegExp[] {
  // JSON preserves boundaries and order, including patterns containing commas.
  const key = JSON.stringify(patterns);
  const cached = compiledLists.get(key);
  if (cached !== undefined) {
    compiledLists.delete(key);
    compiledLists.set(key, cached);
    return cached;
  }

  // The compiler has no global/sticky flags; matching does not advance lastIndex.
  const compiled = Object.freeze(patterns.map(globToRegExp));
  if (compiledLists.size >= MAX_COMPILED_GLOB_LISTS) {
    const oldest = compiledLists.keys().next();
    if (!oldest.done) compiledLists.delete(oldest.value);
  }
  compiledLists.set(key, compiled);
  return compiled;
}

export function matchesCompiledGlobs(notePath: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(notePath));
}
