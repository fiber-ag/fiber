import assert from "node:assert/strict";
import { test } from "node:test";
import { activeParagraph, readableTurns, talkBySpeaker, type Seg } from "./video-transcript.ts";

const seg = (t0: number, t1: number, text: string, speaker: string | null = "S1"): Seg => ({ t0, t1, text, speaker });
const words = (n: number, w = "word") => Array.from({ length: n }, () => w).join(" ");

test("consecutive segments by one voice form a turn, and a new voice opens the next", () => {
  const turns = readableTurns([seg(0, 4, "Good morning."), seg(4, 9, "Rates are on hold."), seg(9, 12, "Why is that?", "S2"), seg(12, 15, "Inflation.", "S1")]);
  assert.deepEqual(turns.map((t) => [t.speaker, t.start, t.paragraphs.map((p) => p.text)]), [
    ["S1", 0, ["Good morning. Rates are on hold."]],
    ["S2", 9, ["Why is that?"]],
    ["S1", 12, ["Inflation."]],
  ]);
});

test("two labels that stand for one person read as one turn", () => {
  const who = (l: string | null) => (l === "S3" ? "S1" : l);
  const turns = readableTurns([seg(0, 4, "One."), seg(4, 8, "Two.", "S3")], who);
  assert.deepEqual(turns.map((t) => [t.speaker, t.paragraphs.length]), [["S1", 1]]);
});

test("a long turn breaks into paragraphs at the first sentence end past 35 words, each timed inside its segment", () => {
  const first = words(36) + ".";
  const turns = readableTurns([seg(100, 200, first + " " + words(5) + ".")]);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].paragraphs.map((p) => p.text), [first, words(5) + "."]);
  assert.equal(turns[0].paragraphs[0].start, 100);
  // The second sentence starts where its text starts, as a share of the segment.
  const share = (first.length + 1) / (first.length + 1 + words(5).length + 1);
  assert.ok(Math.abs(turns[0].paragraphs[1].start - (100 + 100 * share)) < 0.001);
});

test("text with no sentence ends, as auto captions have, is cut every 50 words", () => {
  const caps = Array.from({ length: 12 }, (_, i) => seg(i * 5, i * 5 + 5, words(10), null));
  const turns = readableTurns(caps);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].speaker, null);
  assert.deepEqual(turns[0].paragraphs.map((p) => [p.start, p.text.split(" ").length]), [[0, 50], [25, 50], [50, 20]]);
});

test("empty segments are dropped", () => {
  assert.deepEqual(readableTurns([seg(0, 1, "  "), seg(1, 2, "")]), []);
});

test("the paragraph playing at a time is the last that started at or before it", () => {
  const starts = [0, 10, 20];
  assert.deepEqual([-1, 0, 9.9, 10, 25, 1e6].map((t) => activeParagraph(starts, t)), [-1, 0, 0, 1, 2, 2]);
  assert.equal(activeParagraph([], 5), -1);
});

test("talk per speaker: seconds held, first appearance and share, most talk first", () => {
  const talk = talkBySpeaker([seg(0, 10, "a"), seg(10, 40, "b", "S2"), seg(40, 50, "c"), seg(50, 60, "d", null)]);
  assert.deepEqual(talk, [
    { speaker: "S2", talkS: 30, firstAt: 10, share: 0.5 },
    { speaker: "S1", talkS: 20, firstAt: 0, share: 20 / 60 },
    { speaker: null, talkS: 10, firstAt: 50, share: 10 / 60 },
  ]);
});
