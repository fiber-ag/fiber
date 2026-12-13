import { expect, test } from "vitest";

import type { Reading } from "../src/agents/caption";
import type { Speaker, Turn } from "../src/contracts";
import { captionKey, captionVerdict, closeAt, createCaptionMemo, framesDuring, judgeSpan, type OpenSpan, pushReading, speechSeconds } from "../src/pipeline/captions";

const person = (t: number, name: string): Reading => ({ t, frameId: t, kind: "person", name, title: "Economist", text: null });
const cfg = { caption_share: 0.7, caption_min_speech_s: 3 };
const turn = (t0: number, t1: number, speaker_id: string): Turn => ({ t0, t1, speaker_id });

test("person readings with the same name (case and spacing ignored) form one span, closed by the next different reading", () => {
  let open: OpenSpan | null = null;
  const closed = [];
  for (const r of [person(7, "Arif Husain"), person(9, "ARIF  HUSAIN"), { t: 15, frameId: 15, kind: "headline", name: null, title: null, text: "RATES" } as Reading]) {
    const step = pushReading(open, r, 8);
    open = step.open;
    if (step.closed) closed.push(step.closed);
  }
  expect(open).toBeNull();
  expect(closed).toHaveLength(1);
  expect(closed[0]).toMatchObject({ key: "arif husain", name: "Arif Husain", t0: 7, lastT: 9, t1: 15, firstFrameId: 7 });
  expect(closeAt({ ...closed[0]!, lastT: 30 }, 25, 8).t1).toBe(30);
  expect(closeAt({ ...closed[0]!, lastT: 30 }, 60, 8).t1).toBe(38);
});

test("a span ends at most caption_max_hold_s after its last reading", () => {
  const first = pushReading(null, person(7, "Arif Husain"), 8);
  const next = pushReading(first.open, { t: 40, frameId: 40, kind: "headline", name: null, title: null, text: "RATES" }, 8);
  expect(next.closed).toMatchObject({ t0: 7, lastT: 7, t1: 15 });
});

test("dominance: clipped speech per id, no dominant speaker, a dominant one, and too little speech", () => {
  const seconds = speechSeconds([turn(0, 15, "S2"), turn(15, 30, "S4")], 5, 25);
  expect(seconds).toEqual({ S2: 10, S4: 10 });
  expect(judgeSpan(seconds, cfg)).toEqual({ speakerId: null, shares: { S2: 0.5, S4: 0.5 }, reason: "no dominant speaker: S2 0.50, S4 0.50" });
  expect(judgeSpan(speechSeconds([turn(0, 7, "S2"), turn(7, 30, "S4")], 5, 25), cfg)).toEqual({ speakerId: "S4", shares: { S2: 0.1, S4: 0.9 }, reason: null });
  expect(judgeSpan({ S2: 2 }, cfg).reason).toBe("only 2.0 s of labelled speech");
});

test("a span with no labelled speech is rejected, even when no minimum is set", () => {
  expect(judgeSpan({}, { ...cfg, caption_min_speech_s: 0 })).toEqual({ speakerId: null, shares: {}, reason: "no labelled speech" });
  expect(judgeSpan({ S2: 0 }, { ...cfg, caption_min_speech_s: 0 })).toEqual({ speakerId: null, shares: { S2: 0 }, reason: "no labelled speech" });
});

test("captionVerdict keeps a caption name held at an equal or higher share", () => {
  const base: Speaker = {
    speaker_id: "S4", first_seen_t: 0, last_seen_t: 0, talk_s: 0, merged_into: null,
    name: "Arif Husain", role: null, name_confidence: 0.9, name_quote: null, name_call_id: null, name_source: "caption", name_frame_id: 7, promo: false,
  };
  expect(captionVerdict(base, 0.8, "Jane Doe")).toBe("keeps caption name Arif Husain at 0.90");
  expect(captionVerdict(base, 0.95, "Jane Doe")).toBeNull();
  expect(captionVerdict({ ...base, name_source: "transcript", name_confidence: 0.99 }, 0.8, "Jane Doe")).toBeNull();
  expect(captionVerdict(undefined, 0.8, "Jane Doe")).toBeNull();
  // The name already held, seen again at no higher share, is not a rejection.
  expect(captionVerdict(base, 0.8, "ARIF  HUSAIN")).toBeNull();
});

test("captionKey is the text's letters alone: a ticker price moving beside a caption does not make it a new caption", () => {
  expect(captionKey("2,651.80 3.30 0.12% LISA ABRAMOWICZ BLOOMBERGNEWS")).toBe("lisaabramowiczbloombergnews");
  expect(captionKey("2,655.10 6.60 0.25% Lisa  Abramowicz BLOOMBERG NEWS")).toBe("lisaabramowiczbloombergnews");
  expect(captionKey("5.2931 A0.0093")).toBe("");
  expect(captionKey("M&A: 大 Müller")).toBe("ma大müller");
});

test("the memo reuses a person reading at once, and any other reading only after it was read that often", () => {
  const memo = createCaptionMemo(2);
  const other = { kind: "other" as const, name: null, title: null, text: "BRENT CRUDE" };
  expect(memo.get("brentcrude")).toBeNull();
  memo.put("brentcrude", other, 1);
  expect(memo.get("brentcrude")).toBeNull();
  memo.put("brentcrude", { ...other, kind: "headline" }, 2);
  expect(memo.get("brentcrude")).toEqual({ ...other, kind: "headline", callId: 2 });
  // Read once as a person, it is that person's caption from then on, whatever a later read says, in the first spelling.
  memo.put("brentcrude", { kind: "person", name: "Brent Crude", title: null, text: "BRENT CRUDE" }, 3);
  memo.put("brentcrude", { kind: "person", name: "Brent Krude", title: null, text: "BRENT CRUDE" }, 4);
  expect(memo.get("brentcrude")).toMatchObject({ kind: "person", name: "Brent Crude", callId: 3 });

  const off = createCaptionMemo(0);
  off.put("x", { kind: "person", name: "A B", title: null, text: null }, 1);
  expect(off.get("x")).toBeNull();
  const small = createCaptionMemo(1, 2);
  for (const key of ["a", "b", "c"]) small.put(key, other, 1);
  expect([small.get("a"), small.get("c")?.callId]).toEqual([null, 1]);
});

test("framesDuring keeps the crops on screen while a turn is spoken: until the next crop, for the hold at most", () => {
  const frames = [{ t: 0 }, { t: 10 }, { t: 12 }, { t: 100 }];
  const pick = (turns: { t0: number; t1: number }[]) => framesDuring(frames, turns, 8).map((f) => f.t);
  expect(pick([])).toEqual([]);
  // 0 holds until 8, 10 until 12, 12 until 20, 100 until 108.
  expect(pick([{ t0: 7, t1: 11 }])).toEqual([0, 10]);
  expect(pick([{ t0: 8, t1: 10 }])).toEqual([]);
  expect(pick([{ t0: 19, t1: 101 }])).toEqual([12, 100]);
});
