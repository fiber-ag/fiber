import { expect, test } from "vitest";

import type { Segment } from "../src/contracts";
import { buildTurns, settledTurns, type Turn, type WordItem, wordItems } from "../src/pipeline/turns";

const item = (n: number, speaker: string | null, text: string): WordItem => ({ segmentId: 1, word: n, t0: n, t1: n + 1, speaker_id: speaker, text });
const same = (id: string | null) => id;
const turn = (t1: number): Turn => ({ t0: t1 - 10, t1, speaker_id: "S1", text: "x", end: { segmentId: 1, word: 0 } });

test("words of one speaker become one turn with the first t0, the last t1 and the last word as its end", () => {
  expect(buildTurns([item(0, "S1", "a"), item(1, "S1", "b"), item(2, "S1", "c")], same)).toEqual([
    { t0: 0, t1: 3, speaker_id: "S1", text: "a b c", end: { segmentId: 1, word: 2 } },
  ]);
});

test("a speaker change starts a turn, and null is its own run", () => {
  const turns = buildTurns([item(0, "S1", "a"), item(1, "S2", "b"), item(2, null, "c"), item(3, null, "d")], same);
  expect(turns.map((t) => [t.speaker_id, t.text])).toEqual([["S1", "a"], ["S2", "b"], [null, "c d"]]);
});

test("a long run is cut at a word boundary before 600 characters", () => {
  const items = Array.from({ length: 7 }, (_, i) => item(i, "S1", String(i).repeat(100)));
  const turns = buildTurns(items, same);
  expect(turns).toHaveLength(2);
  expect(turns[0]!.text.length).toBeLessThanOrEqual(600);
  expect(turns.map((t) => t.text).join(" ")).toBe(items.map((i) => i.text).join(" "));
});

test("resolve joins a merged speaker's words to the survivor's", () => {
  const turns = buildTurns([item(0, "S1", "a"), item(1, "S2", "b"), item(2, "S1", "c")], (id) => (id === "S2" ? "S1" : id));
  expect(turns).toMatchObject([{ t0: 0, t1: 3, speaker_id: "S1", text: "a b c" }]);
});

test("whatever the speakers, the turns hold every word once, in order, and each end is its last word", () => {
  const cycle = ["S1", "S1", "S2", null];
  const items = Array.from({ length: 50 }, (_, i) => item(i, cycle[i % 4] ?? null, `w${i}`));
  const turns = buildTurns(items, same, 20);
  expect(turns.map((t) => t.text).join(" ")).toBe(items.map((i) => i.text).join(" "));
  for (const t of turns) expect(t.text.split(" ").at(-1)).toBe(`w${t.end.word}`);
});

test("wordItems folds unlabelled words and turns a segment without words into one unlabelled item", () => {
  const word = (w: string, speaker: string | null) => ({ w, t0: 0, t1: 1, p: 1, speaker_id: speaker });
  const segs: Segment[] = [
    { id: 7, session_id: "x", t0: 0, t1: 3, text: "a b", words: [word("a", "S1"), word("b", null)] },
    { id: 8, session_id: "x", t0: 3, t1: 5, text: "no words", words: [] },
  ];
  expect(wordItems(segs).map((i) => [i.segmentId, i.word, i.speaker_id, i.text])).toEqual([[7, 0, "S1", "a"], [7, 1, "S1", "b"], [8, 0, null, "no words"]]);
});

test("an unsettled turn holds back every turn after it", () => {
  const turns = [turn(100), turn(250), turn(200), turn(400)];
  expect(settledTurns(turns, { clock: 400, settleS: 180, final: false })).toEqual([turns[0]]);
  expect(settledTurns(turns, { clock: 400, settleS: 180, final: true })).toEqual(turns);
});

test("settledTurns keeps what ends by clock - settleS, holds back the last turn, and releases all when final", () => {
  const turns = [turn(100), turn(200), turn(300)];
  expect(settledTurns(turns, { clock: 400, settleS: 180, final: false })).toEqual(turns.slice(0, 2));
  expect(settledTurns(turns, { clock: 1000, settleS: 180, final: false })).toEqual(turns.slice(0, 2));
  expect(settledTurns(turns, { clock: 0, settleS: 180, final: true })).toEqual(turns);
  expect(settledTurns([], { clock: 1000, settleS: 180, final: true })).toEqual([]);
});
