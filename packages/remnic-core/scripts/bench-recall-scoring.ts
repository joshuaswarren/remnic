/** Run unchanged on both revisions: pnpm exec tsx packages/remnic-core/scripts/bench-recall-scoring.ts */
import assert from "node:assert/strict";
import { parseRecallSearchQuery, scoreRecallSearchText } from "../src/recall-tokenization.js";

// Interactive recall scores up to 48 candidates, reading the first 4096 characters of each.
const query = parseRecallSearchQuery("project color release status");
for (const [name, prose] of Object.entries({
  plain: "Deployment completed after integration testing of the current package. Updated the configuration and validated version compatibility. ",
  contractions: "We can't deploy until we've checked the team's configuration. It'll need a follow-up review. ",
  multilingual: "Résumé de la mise à jour : les modèles sont prêts. 東京の天気と予報。 ",
})) {
  for (const size of [256, 4096]) {
    const texts = Array.from({ length: 48 }, (_, i) => {
      const prefix = `Project ${i} ${i % 2 ? "colour release status" : "release"}: `;
      return (prefix + prose.repeat(Math.ceil(size / prose.length))).slice(0, size);
    });
    const times: number[] = [];
    for (let round = -10; round < 51; round++) {
      const start = process.cpuUsage();
      const scores = texts.map((text) => scoreRecallSearchText(query, text));
      const { user, system } = process.cpuUsage(start);
      if (round >= 0) times.push((user + system) / 1000);
      scores.forEach((score, i) => assert.equal(score, i % 2 ? 1 : 0.5));
    }
    times.sort((a, b) => a - b);
    console.log(name, size, "p50/p95 CPU ms", times[25]!.toFixed(3), times[48]!.toFixed(3));
  }
}
