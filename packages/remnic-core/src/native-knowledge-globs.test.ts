import assert from "node:assert/strict";
import test from "node:test";

import { compileGlobs, matchesCompiledGlobs } from "./native-knowledge-globs.js";

test("equal lists reuse the compiled matchers across config instances", () => {
  const first = compileGlobs(["docs/**/*.md", "literal[1]+.md"]);
  const second = compileGlobs(["docs/**/*.md", "literal[1]+.md"]);
  assert.strictEqual(second, first);
  assert.equal(matchesCompiledGlobs("docs/readme.md", second), true);
  assert.equal(matchesCompiledGlobs("docs/team/readme.md", second), true);
  assert.equal(matchesCompiledGlobs("literal[1]+.md", second), true);
  assert.equal(matchesCompiledGlobs("literal1.md", second), false);
  assert.equal(matchesCompiledGlobs("docs/team/readme.txt", second), false);
});

test("editing a config array in place does not reuse obsolete matchers", () => {
  const patterns = ["shared/*.md"];
  const previous = compileGlobs(patterns);
  assert.equal(matchesCompiledGlobs("shared/note.md", previous), true);

  patterns[0] = "public/*.md";
  const changed = compileGlobs(patterns);
  assert.notStrictEqual(changed, previous);
  assert.equal(matchesCompiledGlobs("shared/note.md", changed), false);
  assert.equal(matchesCompiledGlobs("public/note.md", changed), true);
  assert.strictEqual(compileGlobs(["shared/*.md"]), previous);

  patterns.length = 0;
  assert.equal(matchesCompiledGlobs("public/note.md", compileGlobs(patterns)), false);
});

test("pattern boundaries and order are part of the cache key", () => {
  const commaInPattern = compileGlobs(["a,b.md", "c.md"]);
  const differentBoundaries = compileGlobs(["a", "b.md,c.md"]);
  const reversed = compileGlobs(["c.md", "a,b.md"]);
  assert.notStrictEqual(commaInPattern, differentBoundaries);
  assert.equal(matchesCompiledGlobs("a,b.md", differentBoundaries), false);
  assert.equal(matchesCompiledGlobs("b.md,c.md", differentBoundaries), true);
  assert.deepEqual(reversed.map((pattern) => pattern.source), [...commaInPattern].reverse().map((pattern) => pattern.source));
});

test("the bounded cache retains recently used lists and recompiles evicted lists", () => {
  const cold = ["cache-test/cold/*.md"];
  const hot = ["cache-test/hot/*.md"];
  const coldMatchers = compileGlobs(cold);
  const hotMatchers = compileGlobs(hot);
  for (let i = 0; i < 127; i += 1) {
    assert.strictEqual(compileGlobs(hot), hotMatchers);
    compileGlobs([`cache-test/churn/${i}/*.md`]);
  }
  assert.strictEqual(compileGlobs(hot), hotMatchers);
  const reopened = compileGlobs(cold);
  assert.notStrictEqual(reopened, coldMatchers);
  assert.equal(matchesCompiledGlobs("cache-test/cold/item.md", reopened), true);
});
