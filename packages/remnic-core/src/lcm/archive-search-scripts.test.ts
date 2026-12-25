import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LcmArchive } from "./archive.js";
import { ensureLcmStateDir, openLcmDatabase } from "./schema.js";

const SESSION = "session-scripts";

async function withArchive(run: (archive: LcmArchive) => void): Promise<void> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-lcm-scripts-"));
  await ensureLcmStateDir(memoryDir);
  const db = openLcmDatabase(memoryDir);
  try {
    run(new LcmArchive(db));
  } finally {
    db.close();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

// Each turn shares no word with the others, so a query must find its own turn and nothing else.
const TURNS = [
  { script: "Russian", query: "Базу данных?", content: "Мы решили перенести базу данных в четверг" },
  { script: "French", query: "café", content: "Le café ferme à midi" },
  { script: "German", query: "Was sagte Müller", content: "Herr Müller hat den Vertrag unterschrieben" },
  { script: "Greek", query: "συνάντηση", content: "Η συνάντηση μεταφέρθηκε αύριο" },
  { script: "Hindi", query: "बैठक", content: "कल की बैठक स्थगित हो गई" },
  { script: "Korean", query: "금요일로", content: "회의를 금요일로 옮겼다" },
  { script: "decomposed accents", query: "re\u0301sume\u0301", content: "Send the résumé tonight" },
] as const;

test("a history search finds the turn in every script", async () => {
  await withArchive((archive) => {
    TURNS.forEach((turn, index) => archive.appendMessage(SESSION, index, "user", turn.content));
    TURNS.forEach((turn, index) => {
      const found = (hits: Array<{ turn_index: number }>) => hits.map((hit) => hit.turn_index);
      assert.deepEqual(found(archive.search(turn.query, 5, SESSION)), [index], `${turn.script}: search`);
      assert.deepEqual(found(archive.searchWithContent(turn.query, 5, SESSION)), [index], `${turn.script}: full text`);
    });
  });
});

test("the excerpt of a long turn is centred on a non-Latin query word", async () => {
  await withArchive((archive) => {
    const padding = "обычный текст без важных деталей. ".repeat(100);
    archive.appendMessage(SESSION, 0, "user", `${padding}Дедлайн перенесли на пятницу. ${padding}`);
    const [hit] = archive.searchWithContent("дедлайн", 5, SESSION, 500);
    assert.ok(hit, "the turn is found");
    assert.match(hit.content, /Дедлайн перенесли на пятницу/);
    assert.ok(hit.content.length < 1000, "only an excerpt is returned");
  });
});

test("a query with no words in it finds nothing", async () => {
  await withArchive((archive) => {
    archive.appendMessage(SESSION, 0, "user", "Le café ferme à midi");
    assert.deepEqual(archive.search("?! … «»", 5, SESSION), []);
    assert.deepEqual(archive.searchWithContent("🙂 🚀", 5, SESSION), []);
  });
});
