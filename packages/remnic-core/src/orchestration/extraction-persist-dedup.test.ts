import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import type { StorageManager } from "../storage.js";
import type { MemoryFile, MemoryFrontmatter, MemoryLink } from "../types.js";
import type { ExtractionPersistDeps } from "./extraction-persist-deps.js";
import { ExtractionAnchorSnapshot } from "./extraction-anchor-snapshot.js";
import {
  resolveDedupContradictionOnSurvivor,
  type DedupContradictionVerdict,
  type DedupPostConfirmContext,
} from "./extraction-persist-dedup.js";

const CONNECTOR = "test-connector";
const OLD_ID = "old-fact";
const SURVIVOR_ID = "survivor-fact";

function memoryFixture(id: string, overrides: Partial<MemoryFrontmatter> = {}): MemoryFile {
  return {
    path: path.join("hot", `${id}.md`),
    content: "User prefers dark mode",
    frontmatter: {
      id,
      category: "fact",
      created: "2026-08-01T00:00:00.000Z",
      updated: "2026-08-01T00:00:00.000Z",
      source: "test",
      confidence: 0.9,
      confidenceTier: "explicit",
      tags: [],
      status: "active",
      sourceConnector: CONNECTOR,
      ...overrides,
    },
  };
}

type ResolveCall = {
  verdict: DedupContradictionVerdict;
  newMemoryId: string;
  postWriteGuard: boolean;
};

type AnnotateCall = {
  memory: MemoryFile;
  patch: Partial<MemoryFrontmatter>;
};

function makeCtx(args: {
  hot?: MemoryFile[];
  cold?: MemoryFile[];
  retiredOnLookup?: MemoryFile | null;
  resolveOutcome?: "resolved" | "lost_race" | "supersede_failed" | "not_attempted" | "blocked";
  contradictionAutoResolve?: boolean;
  unchangedWriteOk?: boolean | boolean[];
}) {
  const resolveCalls: ResolveCall[] = [];
  const ifUnchangedWrites: AnnotateCall[] = [];
  const plainWrites: AnnotateCall[] = [];
  const removedAnchors: string[] = [];

  const storageStub: Pick<
    StorageManager,
    | "dir"
    | "readAllMemories"
    | "readAllColdMemories"
    | "getMemoryByIdIncludingArchived"
    | "writeMemoryFrontmatterIfUnchanged"
    | "writeMemoryFrontmatter"
  > = {
    dir: "/synthetic",
    readAllMemories: async () => args.hot ?? [],
    readAllColdMemories: async () => args.cold ?? [],
    getMemoryByIdIncludingArchived: async (id: string) =>
      id === OLD_ID ? (args.retiredOnLookup ?? null) : null,
    writeMemoryFrontmatterIfUnchanged: async (memory, patch) => {
      const attempt = ifUnchangedWrites.length;
      ifUnchangedWrites.push({ memory, patch });
      const ok = args.unchangedWriteOk ?? true;
      return Array.isArray(ok) ? (ok[Math.min(attempt, ok.length - 1)] ?? true) : ok;
    },
    writeMemoryFrontmatter: async (memory, patch) => {
      plainWrites.push({ memory, patch });
      return true;
    },
  };
  // SAFETY: the dedup helper only touches the members this Pick names.
  const storage = storageStub as StorageManager;

  const depsStub: Pick<ExtractionPersistDeps, "config" | "applyDeferredContradictionResolve"> = {
    // SAFETY: the survivor-resolve helper reads only contradictionAutoResolve.
    config: {
      contradictionAutoResolve: args.contradictionAutoResolve ?? true,
    } as ExtractionPersistDeps["config"],
    applyDeferredContradictionResolve: async (verdict, _storage, newMemoryId, postWriteGuard) => {
      // SAFETY: the helper always hands the verdict it was given.
      resolveCalls.push({ verdict: verdict as DedupContradictionVerdict, newMemoryId, postWriteGuard });
      return args.resolveOutcome ?? "resolved";
    },
  };
  // SAFETY: the survivor-resolve helper only calls the members this Pick names.
  const deps = depsStub as ExtractionPersistDeps;

  const anchorSnapshots = new ExtractionAnchorSnapshot();

  const ctx: DedupPostConfirmContext = {
    deps,
    storage,
    // SAFETY: the helper never reads the fact — these fields satisfy the context type.
    fact: { content: "User prefers dark mode", confidence: 0.9 } as DedupPostConfirmContext["fact"],
    writeCategory: "fact",
    factLoopIndex: 0,
    importanceLevel: "normal",
    faithfulnessMode: "off",
    contentHashDedupKey: "User prefers dark mode",
    dedupMatchOpts: {
      category: "fact",
      contentHashDedupKey: "User prefers dark mode",
      connector: CONNECTOR,
      citationEnabled: false,
      citationTemplate: "",
    },
    anchorSnapshots,
    backfillPromotionCopies: async () => {},
  };
  return { ctx, resolveCalls, ifUnchangedWrites, plainWrites, removedAnchors, anchorSnapshots };
}

function verdict(overrides: Partial<DedupContradictionVerdict> = {}): DedupContradictionVerdict {
  return {
    supersededId: OLD_ID,
    confidence: 0.87,
    reason: "CUSUM gate alarmed",
    supersededPath: `/synthetic/hot/${OLD_ID}.md`,
    supersededCreated: "2026-08-01T00:00:00.000Z",
    supersededTags: [],
    supersedeAuthorized: true,
    ...overrides,
  };
}

test("authorized resolve persists supersedes plus the contradicts link on the surviving copy", async () => {
  const survivor = memoryFixture(SURVIVOR_ID);
  const retired = memoryFixture(OLD_ID, {
    status: "superseded",
    supersededBy: SURVIVOR_ID,
  });
  const h = makeCtx({
    hot: [survivor],
    retiredOnLookup: retired,
    resolveOutcome: "resolved",
  });

  await resolveDedupContradictionOnSurvivor(h.ctx, verdict());

  assert.equal(h.resolveCalls.length, 1, "the authorized verdict resolves once");
  assert.equal(h.resolveCalls[0]!.newMemoryId, SURVIVOR_ID);
  assert.equal(h.resolveCalls[0]!.postWriteGuard, false);

  assert.equal(h.ifUnchangedWrites.length, 1, "one fingerprint-checked frontmatter write");
  const patch = h.ifUnchangedWrites[0]!.patch;
  assert.equal(patch.supersedes, OLD_ID, "the survivor records the forward edge");
  const link = (patch.links ?? []).find(
    (l: MemoryLink) => l.targetId === OLD_ID && l.linkType === "contradicts",
  );
  assert.ok(link, "the contradicts link is recorded for review");
  assert.equal(link.strength, 0.87);
  assert.equal(link.reason, "CUSUM gate alarmed");
});

test("the contradiction link reaches a cold-tier surviving copy", async () => {
  const coldSurvivor = memoryFixture(SURVIVOR_ID, {
    status: "active",
  });
  coldSurvivor.path = path.join("/synthetic", "cold", `${SURVIVOR_ID}.md`);
  const h = makeCtx({ cold: [coldSurvivor], resolveOutcome: "resolved" });

  await resolveDedupContradictionOnSurvivor(h.ctx, verdict({ supersedeAuthorized: false }));

  assert.equal(
    h.ifUnchangedWrites.length + h.plainWrites.length,
    1,
    "a cold survivor is annotated by path — a hot-only addLinksToMemory lookup would miss it",
  );
  const write = h.ifUnchangedWrites[0] ?? h.plainWrites[0];
  assert.ok(write!.memory.path.includes(`${path.sep}cold${path.sep}`));
  assert.ok(
    (write!.patch.links ?? []).some(
      (l: MemoryLink) => l.targetId === OLD_ID && l.linkType === "contradicts",
    ),
  );
});

test("an alarmed verdict from a window-suppressed write retires the old memory under the winner", async () => {
  // Batch-43 thread: a raced write loses the fact-dedup window after its
  // CUSUM verdict already alarmed and reset. The verdict must land on the
  // winning copy, not be discarded — re-detecting would double-advance the
  // accumulator.
  const winner = memoryFixture(SURVIVOR_ID);
  const retired = memoryFixture(OLD_ID, {
    status: "superseded",
    supersededBy: SURVIVOR_ID,
  });
  const h = makeCtx({ hot: [winner], retiredOnLookup: retired, resolveOutcome: "resolved" });

  await resolveDedupContradictionOnSurvivor(h.ctx, verdict());

  assert.equal(h.resolveCalls.length, 1);
  assert.equal(h.resolveCalls[0]!.newMemoryId, SURVIVOR_ID);
  const patch = h.ifUnchangedWrites[0]!.patch;
  assert.equal(patch.supersedes, OLD_ID);
});

test("an unauthorized verdict still annotates but never resolves or claims supersession", async () => {
  const survivor = memoryFixture(SURVIVOR_ID);
  const h = makeCtx({ hot: [survivor] });

  await resolveDedupContradictionOnSurvivor(h.ctx, verdict({ supersedeAuthorized: false }));

  assert.equal(h.resolveCalls.length, 0, "the gate has not alarmed — no resolve");
  const patch = h.ifUnchangedWrites[0]!.patch;
  assert.equal(patch.supersedes, undefined);
  assert.ok(
    (patch.links ?? []).some(
      (l: MemoryLink) => l.targetId === OLD_ID && l.linkType === "contradicts",
    ),
    "accumulating evidence still records the review link",
  );
});

test("a lost race under another replacement does not claim supersedes on the survivor", async () => {
  const survivor = memoryFixture(SURVIVOR_ID);
  const retiredElsewhere = memoryFixture(OLD_ID, {
    status: "superseded",
    supersededBy: "someone-else",
  });
  const h = makeCtx({
    hot: [survivor],
    retiredOnLookup: retiredElsewhere,
    resolveOutcome: "lost_race",
  });

  await resolveDedupContradictionOnSurvivor(h.ctx, verdict());

  const patch = h.ifUnchangedWrites[0]!.patch;
  assert.equal(
    patch.supersedes,
    undefined,
    "the survivor did not retire the old memory — claiming the forward edge would fork the chain",
  );
  assert.ok(
    (patch.links ?? []).some(
      (l: MemoryLink) => l.targetId === OLD_ID && l.linkType === "contradicts",
    ),
  );
});

test("no surviving copy leaves nothing behind", async () => {
  const h = makeCtx({});
  await resolveDedupContradictionOnSurvivor(h.ctx, verdict());
  assert.equal(h.resolveCalls.length, 0);
  assert.equal(h.ifUnchangedWrites.length, 0);
  assert.equal(h.plainWrites.length, 0);
});

test("a concurrent change retries the annotation on the fresh snapshot, fingerprint-checked", async () => {
  const survivor = memoryFixture(SURVIVOR_ID);
  const fresh = memoryFixture(SURVIVOR_ID, { updated: "2026-08-02T00:00:00.000Z" });
  const h = makeCtx({
    hot: [survivor],
    unchangedWriteOk: [false, true],
    resolveOutcome: "resolved",
  });
  // The second find returns the changed copy.
  let finds = 0;
  const origRead = h.ctx.storage.readAllMemories;
  h.ctx.storage.readAllMemories = async () => (finds++ === 0 ? [survivor] : [fresh]);
  void origRead;

  await resolveDedupContradictionOnSurvivor(h.ctx, verdict({ supersedeAuthorized: false }));

  assert.equal(h.ifUnchangedWrites.length, 2, "both attempts are fingerprint-checked");
  assert.equal(h.ifUnchangedWrites[1]!.memory, fresh, "the retry annotates the fresh snapshot");
  assert.equal(h.plainWrites.length, 0, "no unchecked write can clobber a concurrent change");
});

test("a fingerprint conflict on the retry stops without an unchecked write", async () => {
  const survivor = memoryFixture(SURVIVOR_ID);
  const fresh = memoryFixture(SURVIVOR_ID, { updated: "2026-08-02T00:00:00.000Z" });
  const h = makeCtx({ hot: [survivor], unchangedWriteOk: false, resolveOutcome: "resolved" });
  let finds = 0;
  h.ctx.storage.readAllMemories = async () => (finds++ === 0 ? [survivor] : [fresh]);

  await resolveDedupContradictionOnSurvivor(h.ctx, verdict({ supersedeAuthorized: false }));

  assert.equal(h.ifUnchangedWrites.length, 2, "the retry was attempted once");
  assert.equal(h.plainWrites.length, 0, "a stale retry never falls back to an unchecked write");
});

test("a retry on a different duplicate keeps contradicts but cannot claim supersedes", async () => {
  const winner = memoryFixture(SURVIVOR_ID);
  const otherCopy = memoryFixture("other-copy", {
    updated: "2026-08-02T00:00:00.000Z",
  });
  const retired = memoryFixture(OLD_ID, {
    status: "superseded",
    supersededBy: SURVIVOR_ID,
  });
  const h = makeCtx({
    hot: [winner],
    retiredOnLookup: retired,
    unchangedWriteOk: [false, true],
    resolveOutcome: "resolved",
  });
  let finds = 0;
  h.ctx.storage.readAllMemories = async () => (finds++ === 0 ? [winner] : [otherCopy]);

  await resolveDedupContradictionOnSurvivor(h.ctx, verdict({ supersedeAuthorized: true }));

  assert.equal(h.ifUnchangedWrites.length, 2);
  const patch = h.ifUnchangedWrites[1]!.patch;
  assert.equal(
    patch.supersedes,
    undefined,
    "supersedes binds to the confirmed replacement id, not any later match",
  );
  assert.ok(
    (patch.links ?? []).some(
      (l) => l.targetId === OLD_ID && l.linkType === "contradicts",
    ),
    "the contradicts link still lands on the retried copy",
  );
});

test("null verdict is a no-op", async () => {
  const h = makeCtx({ hot: [memoryFixture(SURVIVOR_ID)] });
  await resolveDedupContradictionOnSurvivor(h.ctx, null);
  assert.equal(h.resolveCalls.length, 0);
  assert.equal(h.ifUnchangedWrites.length, 0);
});
