import { exactMatch } from "../../../scorer.js";
import { questions } from "./fixture.js";

export interface Pair {
  subject: string;
  recall: string;
  plain: string;
  activeOnly: string;
}

export function evaluateLift(pairs: Pair[]) {
  const bySubject = new Map(pairs.map(pair => [pair.subject, pair]));
  if (pairs.length !== questions.length || bySubject.size !== questions.length) {
    throw new Error("Incomplete or duplicate pairs");
  }
  const cases = questions.map(({ subject, answer }) => {
    const pair = bySubject.get(subject);
    if (!pair) throw new Error(`Missing pair: ${subject}`);
    return {
      ...pair, recallCorrect: exactMatch(pair.recall, answer), plainCorrect: exactMatch(pair.plain, answer),
      activeOnlyCorrect: exactMatch(pair.activeOnly, answer),
    };
  });
  const recallPassRate = cases.filter(row => row.recallCorrect).length / cases.length;
  const plainPassRate = cases.filter(row => row.plainCorrect).length / cases.length;
  const activeOnlyPassRate = cases.filter(row => row.activeOnlyCorrect).length / cases.length;
  const lift = recallPassRate - plainPassRate;
  const pass = lift > 0 && recallPassRate >= activeOnlyPassRate && cases.some(row => row.plainCorrect && row.recallCorrect);
  return { pass, recallPassRate, plainPassRate, activeOnlyPassRate, lift, cases };
}
