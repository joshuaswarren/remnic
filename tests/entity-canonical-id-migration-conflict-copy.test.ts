import assert from "node:assert/strict";
import fsPromises, { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StorageManager, normalizeEntityName } from "../packages/remnic-core/src/storage.js";

const SYNC_SUFFIX = ".sync-conflict-20260101-000000-ABCDEFG";

interface Corpus {
  entities: string;
  journalPath: string;
  writeEntity(id: string, name: string, type?: string): Promise<void>;
  writeFact(entityRef: string): Promise<void>;
  /** Run the migration the way a daemon restart does: with a new manager. */
  restart(): Promise<void>;
  entityIds(): Promise<string[]>;
  factEntityRef(): Promise<string | undefined>;
  journal(): Promise<Journal>;
  writeJournal(journal: Journal): Promise<void>;
}

interface Journal {
  complete: boolean;
  mappings: Record<string, string>;
  blocked?: Record<string, string>;
}

async function withCorpus(run: (corpus: Corpus) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-entity-conflict-copy-"));
  const root = path.join(dir, "memory");
  const entities = path.join(root, "entities");
  const facts = path.join(root, "facts", "2026-03-01");
  const factPath = path.join(facts, "fact-conflict-copy.md");
  const journalPath = path.join(root, "state", "entity-canonical-id-migration-v1.json");
  await mkdir(entities, { recursive: true });
  await mkdir(path.dirname(journalPath));
  await mkdir(facts, { recursive: true });
  try {
    await run({
      entities,
      journalPath,
      writeEntity: (id, name, type = "person") =>
        writeFile(path.join(entities, `${id}.md`), `# ${name}\n\n**Type:** ${type}\n\nStored as ${id}.\n`),
      writeFact: (entityRef) =>
        writeFile(
          factPath,
          "---\nid: fact-conflict-copy\ncategory: fact\nconfidence: 0.9\n"
          + "created: 2026-03-01T00:00:00.000Z\nupdated: 2026-03-01T00:00:00.000Z\n"
          + `entityRef: ${entityRef}\nstatus: active\n---\n\nLikes tea.\n`,
        ),
      restart: async () => {
        const storage = new StorageManager(root);
        await storage.ensureDirectories();
        await storage.drainEntityCanonicalIdMigration();
      },
      entityIds: async () =>
        (await readdir(entities)).filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3)).sort(),
      factEntityRef: async () => /^entityRef: (.*)$/m.exec(await readFile(factPath, "utf8"))?.[1],
      journal: async () => JSON.parse(await readFile(journalPath, "utf8")),
      writeJournal: (journal) => writeFile(journalPath, JSON.stringify({ version: 1, ...journal })),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

for (const [label, originalId, suffix] of [
  ["a Syncthing copy", "person-jane", SYNC_SUFFIX],
  ["a copy named after its host", "person-jane", ".from-laptop.local"],
  ["a copy of a copy", "person-jane", `${SYNC_SUFFIX}.from-laptop`],
  ["a copy of an entity whose type has a dot", "project-api.v1-jane", SYNC_SUFFIX],
] as const) {
  test(`${label} with a different name is parked against its original, not renamed`, async () => {
    await withCorpus(async (corpus) => {
      const type = originalId.slice(0, -"-jane".length);
      const copyId = `${originalId}${suffix}`;
      await corpus.writeEntity(originalId, "Jane", type);
      await corpus.writeEntity(copyId, "Alex", type);

      await corpus.restart();

      assert.deepEqual(await corpus.entityIds(), [originalId, copyId].sort());
      const journal = await corpus.journal();
      assert.equal(journal.mappings[copyId], undefined);
      assert.equal(journal.blocked?.[copyId], originalId);
    });
  });
}

test("deleting a parked copy sends its references to the original, not to the entity it was misnamed after", async () => {
  await withCorpus(async (corpus) => {
    const copyId = `person-jane${SYNC_SUFFIX}`;
    await corpus.writeEntity("person-jane", "Jane");
    await corpus.writeEntity(copyId, "Alex");
    // A real Alex, under an old id. It migrates to person-alex in the first
    // run, so the name inside the copy then points at a file that exists.
    await corpus.writeEntity("contact-alex", "Alex");
    await corpus.writeFact(copyId);

    await corpus.restart();
    assert.deepEqual(await corpus.entityIds(), ["person-alex", "person-jane", copyId].sort());
    assert.equal(await corpus.factEntityRef(), copyId, "a parked copy keeps its references");

    await unlink(path.join(corpus.entities, `${copyId}.md`));
    await corpus.restart();

    assert.equal(await corpus.factEntityRef(), "person-jane");
    assert.equal((await corpus.journal()).mappings[copyId], "person-jane");
  });
});

test("a park written by an older build is corrected when the copy is already gone", async () => {
  await withCorpus(async (corpus) => {
    const copyId = `person-jane${SYNC_SUFFIX}`;
    await corpus.writeEntity("person-jane", "Jane");
    await corpus.writeEntity("person-alex", "Alex");
    await corpus.writeFact(copyId);
    await corpus.writeJournal({ complete: true, mappings: {}, blocked: { [copyId]: "person-alex" } });

    await corpus.restart();

    assert.equal(await corpus.factEntityRef(), "person-jane");
  });
});

test("a copy stays parked when its original is renamed in the same run", async () => {
  await withCorpus(async (corpus) => {
    const renamedId = normalizeEntityName("Café", "person");
    const copyId = `person-caf${SYNC_SUFFIX}`;
    assert.notEqual(renamedId, "person-caf", "the original must need a rename");
    await corpus.writeEntity("person-caf", "Café");
    await corpus.writeEntity(copyId, "Alex");
    await corpus.writeFact(copyId);

    await corpus.restart();
    assert.deepEqual(await corpus.entityIds(), [renamedId, copyId].sort());
    assert.equal((await corpus.journal()).blocked?.[copyId], renamedId);

    await unlink(path.join(corpus.entities, `${copyId}.md`));
    await corpus.restart();
    assert.equal(await corpus.factEntityRef(), renamedId);
  });
});

test("a dot from a custom entity type is not a conflict copy", async () => {
  await withCorpus(async (corpus) => {
    const canonicalId = normalizeEntityName("Café", "project-api.v1");
    await corpus.writeEntity("project-api", "Api", "project");
    await corpus.writeEntity("project-api.v1-caf", "Café", "project-api.v1");

    await corpus.restart();

    assert.deepEqual(await corpus.entityIds(), ["project-api", canonicalId].sort());
    assert.equal((await corpus.journal()).mappings["project-api.v1-caf"], canonicalId);
  });
});

test("a copy whose original is gone still migrates by its own name", async () => {
  await withCorpus(async (corpus) => {
    await corpus.writeEntity(`person-jane${SYNC_SUFFIX}`, "Jane");

    await corpus.restart();

    assert.deepEqual(await corpus.entityIds(), ["person-jane"]);
  });
});

test("a custom type that contains .from- is not a conflict copy, in the scan or after a deletion", async () => {
  await withCorpus(async (corpus) => {
    const type = "project-api.from-sdk";
    const legacyId = `${type}-caf`;
    const canonicalId = normalizeEntityName("Café", type);
    await corpus.writeEntity("project-api", "Api", "project");
    await corpus.writeEntity(legacyId, "Café", type);
    // Different content under the canonical id: an ordinary collision.
    await corpus.writeEntity(canonicalId, "Café", type);
    await corpus.writeFact(legacyId);

    await corpus.restart();
    assert.equal((await corpus.journal()).blocked?.[legacyId], canonicalId);

    await unlink(path.join(corpus.entities, `${legacyId}.md`));
    await corpus.restart();
    assert.equal(await corpus.factEntityRef(), canonicalId);
  });
});

test("a copy stays parked when a crash left its original's rename recorded but not made", async () => {
  await withCorpus(async (corpus) => {
    const renamedId = normalizeEntityName("Café", "person");
    const copyId = `person-caf${SYNC_SUFFIX}`;
    await corpus.writeEntity("person-caf", "Café");
    await corpus.writeEntity(copyId, "Alex");
    await corpus.writeJournal({ complete: false, mappings: { "person-caf": renamedId } });

    await corpus.restart();

    assert.deepEqual(await corpus.entityIds(), [renamedId, copyId].sort());
    assert.equal((await corpus.journal()).blocked?.[copyId], renamedId);
  });
});

test("a copy deleted while its original's rename is pending still hands over its references", async () => {
  await withCorpus(async (corpus) => {
    const renamedId = normalizeEntityName("Café", "person");
    const copyId = `person-caf${SYNC_SUFFIX}`;
    await corpus.writeEntity("person-caf", "Café");
    await corpus.writeFact(copyId);
    await corpus.writeJournal({
      complete: false,
      mappings: { "person-caf": renamedId },
      blocked: { [copyId]: "person-caf" },
    });

    await corpus.restart();

    assert.deepEqual(await corpus.entityIds(), [renamedId]);
    assert.equal(await corpus.factEntityRef(), renamedId);
  });
});

for (const copyFirst of [true, false]) {
  test(`a copy and its original deleted together both resolve, copy ${copyFirst ? "first" : "last"} in the journal`, async () => {
    await withCorpus(async (corpus) => {
      const keptId = normalizeEntityName("Café", "person");
      const copyId = `person-caf${SYNC_SUFFIX}`;
      const parks: Array<[string, string]> = [[copyId, "person-caf"], ["person-caf", keptId]];
      await corpus.writeEntity(keptId, "Café");
      await corpus.writeFact(copyId);
      await corpus.writeJournal({
        complete: true,
        mappings: {},
        blocked: Object.fromEntries(copyFirst ? parks : parks.reverse()),
      });

      await corpus.restart();

      assert.equal(await corpus.factEntityRef(), keptId);
    });
  });
}

test("a copy stays parked when only the old file of its original is deleted", async () => {
  await withCorpus(async (corpus) => {
    const keptId = normalizeEntityName("Café", "person");
    const copyId = `person-caf${SYNC_SUFFIX}`;
    await corpus.writeEntity(keptId, "Café");
    await corpus.writeEntity(copyId, "Alex");
    await corpus.writeJournal({
      complete: true,
      mappings: {},
      blocked: { [copyId]: "person-caf", "person-caf": keptId },
    });

    await corpus.restart();

    assert.deepEqual(await corpus.entityIds(), [keptId, copyId].sort());
    assert.equal((await corpus.journal()).blocked?.[copyId], keptId);
  });
});

test("a promoted park is never published in a journal that says it is complete", async (t) => {
  await withCorpus(async (corpus) => {
    const copyId = `person-jane${SYNC_SUFFIX}`;
    await corpus.writeEntity("person-jane", "Jane");
    await corpus.writeFact(copyId);
    await corpus.writeJournal({ complete: true, mappings: {}, blocked: { [copyId]: "person-jane" } });

    // A crash can stop the migration after any publish, so look at each one.
    const published: Array<{ complete: boolean; factEntityRef: string | undefined }> = [];
    const rename = fsPromises.rename;
    const mocked = t.mock.method(fsPromises, "rename", async (from: string, to: string) => {
      await rename(from, to);
      if (to !== corpus.journalPath) return;
      const { complete, mappings } = await corpus.journal();
      if (mappings[copyId] !== undefined) published.push({ complete, factEntityRef: await corpus.factEntityRef() });
    });
    syncBuiltinESMExports();
    try {
      await corpus.restart();
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }

    assert.equal(published[0]?.factEntityRef, copyId, "the redirect is published before the rewrite");
    for (const { complete, factEntityRef } of published) {
      if (complete) assert.equal(factEntityRef, "person-jane");
    }
  });
});
