import { expect, test } from "vitest";

import type { Media, Speaker, ThumbnailPerson } from "../src/contracts";
import type { Line } from "../src/pipeline/lines";
import { bareName, chapterPeople, correctSpelling, judgeVideoProposals, listedPeople, onThumbnail, personName, renderVideoWindow, talkOf, thumbnailNames, type VideoProposal } from "../src/pipeline/video-naming";

const media = (over: Partial<Media> = {}): Media => ({ title: null, channel: null, channel_id: null, description: null, chapters: [], tags: [], published_at: null, duration_s: null, ...over });
const speaker = (id: string, over: Partial<Speaker> = {}): Speaker => ({
  speaker_id: id, first_seen_t: 0, last_seen_t: 0, talk_s: 0, merged_into: null, name: null, role: null, name_confidence: null, name_quote: null,
  name_call_id: null, name_source: null, name_frame_id: null, promo: false, ...over,
});
let seg = 0;
const line = (t0: number, t1: number, id: string | null, text = "words"): Line => ({ segment_id: ++seg, t0, t1, speaker_id: id, text });
const prop = (over: Partial<VideoProposal>): VideoProposal => ({ speaker_id: "S1", name: "Katrina Dudley", role: null, proof: "quote", confidence: 0.9, quote: "", ...over });

const DESCRIPTION = [
  "Bloomberg Surveillance, hosted by Jonathan Ferro and Lisa Abramowicz.",
  "00:00:00 - US Probing Megaspeed",
  "00:10:00 - Trading Diary | Kohls, US CPI",
  "00:25:13 - Katrina Dudley, Franklin Templeton",
  "00:40:00 - Mike Wilson (Morgan Stanley)",
].join("\n");
const CHAPTERS = [
  { t0: 0, title: "US Probing Megaspeed" }, { t0: 600, title: "Trading Diary | Kohls, US CPI" },
  { t0: 1513, title: "Katrina Dudley, Franklin Templeton" }, { t0: 2400, title: "Mike Wilson (Morgan Stanley)" },
];
const SHOW = media({ title: "Bloomberg Surveillance 12/11/2026", description: DESCRIPTION, chapters: CHAPTERS, tags: ["Jonathan Ferro", "Lisa Abramowicz", "markets", "Bloomberg Surveillance"], duration_s: 3000 });

test("personName takes two to four capitalised words and no organisation", () => {
  expect(personName("  Katrina   Dudley ")).toBe("Katrina Dudley");
  expect(personName("Solana Labs")).toBeNull();
  expect(personName("Katrina")).toBeNull();
  expect(personName("Katrina Dudley and Mike Wilson")).toBeNull();
  expect(personName("katrina dudley")).toBeNull();
});

test("chapterPeople reads a person and a firm off a chapter line, and drops a chapter that is a topic", () => {
  expect(chapterPeople(SHOW)).toEqual([
    { t0: 1513, t1: 2400, name: "Katrina Dudley", role: "Franklin Templeton", line: "00:25:13 - Katrina Dudley, Franklin Templeton" },
    { t0: 2400, t1: 3000, name: "Mike Wilson", role: "Morgan Stanley", line: "00:40:00 - Mike Wilson (Morgan Stanley)" },
  ]);
  // No chapters from YouTube: the description's own time lines are read instead.
  expect(chapterPeople(media({ description: DESCRIPTION })).map((c) => [c.t0, c.t1, c.name])).toEqual([[1513, 2400, "Katrina Dudley"], [2400, null, "Mike Wilson"]]);
  expect(chapterPeople(media({ chapters: [{ t0: 0, title: "US Probing Megaspeed" }, { t0: 60, title: "Lisa Abramowicz" }] }))).toEqual([]);
  expect(chapterPeople(media())).toEqual([]);
});

test("listedPeople is the chapter people and the tags that read as a person", () => {
  expect(listedPeople(SHOW)).toEqual(["Katrina Dudley", "Mike Wilson", "Jonathan Ferro", "Lisa Abramowicz"]);
});

test("correctSpelling takes the description's spelling only when exactly one listed person fits", () => {
  expect(correctSpelling("Jonathan Farrow", ["Jonathan Ferro", "Lisa Abramowicz"])).toBe("Jonathan Ferro");
  expect(correctSpelling("jonathan farrow", ["Jonathan Ferro"])).toBe("Jonathan Ferro");
  expect(correctSpelling("Jonathan Farrow", ["Jonathan Ferro", "Jonathan Ferron"])).toBe("Jonathan Farrow");
  expect(correctSpelling("Cathie Wood", ["Jonathan Ferro", "Lisa Abramowicz"])).toBe("Cathie Wood");
  // The same last name and nobody else with it: a short first name is the same person.
  expect(correctSpelling("Jon Ferro", ["Jonathan Ferro", "Lisa Abramowicz"])).toBe("Jonathan Ferro");
  expect(correctSpelling("Jon Ferro", ["Jonathan Ferro", "Maria Ferro"])).toBe("Jon Ferro");
  expect(correctSpelling("Ferro", ["Jonathan Ferro"])).toBe("Ferro");
  // A short last name two letters off is another person, not a mishearing.
  expect(correctSpelling("Michael Barr", ["Michael Burry"])).toBe("Michael Barr");
  expect(correctSpelling("Michael Burr", ["Michael Burry"])).toBe("Michael Burry");
  expect(correctSpelling("John Lee", ["John Lew"])).toBe("John Lee");
});

// S1 hosts throughout; S2 is the guest of the 1513..2400 chapter; S3 of the last one.
const LINES: Line[] = [
  line(0, 300, "S1", "Good morning, I'm Jonathan Farrow."), line(300, 600, "S4", "And I'm Lisa."), line(600, 1500, "S1"),
  line(1513, 1560, "S1", "Joining us now is Katrina Dudley of Franklin Templeton."), line(1560, 2300, "S2", "Thanks for having me."), line(2300, 2400, "S1"),
  line(2400, 2460, "S1"), line(2460, 2700, "S3"), line(2700, 3000, "S1"),
];
const ROSTER = ["S1", "S2", "S3", "S4"].map((id) => speaker(id));
const judge = (proposals: VideoProposal[], over: { lines?: Line[]; speakers?: Speaker[]; media?: Media } = {}) => {
  const lines = over.lines ?? LINES;
  return judgeVideoProposals(proposals, { lines, speakers: over.speakers ?? ROSTER, talk: talkOf(lines), media: over.media ?? SHOW, floor: 0.7 });
};
const verdicts = (proposals: VideoProposal[], over: Parameters<typeof judge>[1] = {}) => judge(proposals, over).map((j) => [j.status, j.reason]);

test("a quote proof needs the line, the name in it, and enough confidence; the name takes the description's spelling", () => {
  const said = "Good morning, I'm Jonathan Farrow.";
  const [ok] = judge([prop({ speaker_id: "S1", name: "Jonathan Farrow", role: "host", quote: said })]);
  expect(ok).toMatchObject({ status: "accepted", name: "Jonathan Ferro", role: "host", source: "transcript", confidence: 0.9, quote: said, quoteVerified: true });
  // The model may already give the description's spelling: the quote then holds the name as transcribed.
  expect(verdicts([prop({ speaker_id: "S1", name: "Jonathan Ferro", quote: said })])).toEqual([["accepted", null]]);
  expect(verdicts([prop({ speaker_id: "S1", name: "Jonathan Ferro", quote: said, confidence: 0.6 })])).toEqual([["rejected", "confidence 0.60 is below the floor 0.70"]]);
  expect(verdicts([prop({ speaker_id: "S9", name: "Jonathan Ferro", quote: said })])).toEqual([["rejected", "S9 does not speak in the transcript"]]);
  expect(verdicts([prop({ speaker_id: "S1", name: "Jonathan Ferro", quote: "I am Jonathan Ferro" })])).toEqual([["rejected", "quote not in the transcript"]]);
  expect(verdicts([prop({ speaker_id: "S1", name: "Tom Keene", quote: said })])).toEqual([["rejected", "quote does not contain the name"]]);
  const captioned = [speaker("S1", { name: "Jon Ferro", name_source: "caption", name_confidence: 0.8 }), speaker("S2", { name: "K Dudley", name_source: "voiceprint", name_confidence: 0.9 })];
  expect(verdicts([prop({ speaker_id: "S1", name: "Jonathan Ferro", quote: said }), prop({ speaker_id: "S2", quote: "Joining us now is Katrina Dudley of Franklin Templeton." })], { speakers: captioned }))
    .toEqual([["rejected", "S1 has a caption name"], ["rejected", "S2 has a known voice"]]);
});

test("a chapter proof names the speaker who holds the chapter's range, with the description line as its evidence", () => {
  const chapterLine = "00:25:13 - Katrina Dudley, Franklin Templeton";
  // S2 talks 740 s of the 887 s spoken in the range, and nowhere else.
  const [ok] = judge([prop({ speaker_id: "S2", proof: "chapter", confidence: 0.99, quote: chapterLine })]);
  expect(ok).toMatchObject({ status: "accepted", name: "Katrina Dudley", role: "Franklin Templeton", source: "description", confidence: 0.8, quote: chapterLine, quoteVerified: true });
  // The chapter title alone is as good as its line.
  expect(verdicts([prop({ speaker_id: "S2", proof: "chapter", quote: "Katrina Dudley, Franklin Templeton" })])).toEqual([["accepted", null]]);
  // The host speaks in the range too, but mostly outside it.
  expect(verdicts([prop({ speaker_id: "S1", proof: "chapter", quote: chapterLine })])).toEqual([["rejected", "S1 holds 17% of the talk in that chapter, under half"]]);
  const hostHeavy = [line(0, 1000, "S2"), line(1513, 2100, "S2"), line(2100, 2400, "S1")];
  expect(verdicts([prop({ speaker_id: "S2", proof: "chapter", quote: chapterLine })], { lines: hostHeavy })).toEqual([["rejected", "S2 talks more outside that chapter than in it"]]);
  const shared = [line(1513, 1868, "S2"), line(1868, 2400, "S1")];
  expect(verdicts([prop({ speaker_id: "S2", proof: "chapter", quote: chapterLine })], { lines: shared })).toEqual([["rejected", "S2 holds 40% of the talk in that chapter, under half"]]);
  expect(verdicts([prop({ speaker_id: "S2", proof: "chapter", quote: "25:13 Katrina Dudley of Franklin Templeton" })])).toEqual([["rejected", "quote is not a chapter of the description"]]);
  expect(verdicts([prop({ speaker_id: "S2", proof: "chapter", name: "Megaspeed Probe", quote: "00:00:00 - US Probing Megaspeed" })])).toEqual([["rejected", "that chapter names no person"]]);
  expect(verdicts([prop({ speaker_id: "S2", proof: "chapter", name: "Mike Wilson", quote: chapterLine })])).toEqual([["rejected", "that chapter names Katrina Dudley"]]);
});

test("a sole proof needs one voice for nearly all the talk and a title that names exactly one person", () => {
  const title = "Fireside - Raj Gokal (Solana Labs)";
  const talk = (share: number) => [line(0, share * 10, "S1"), line(share * 10, 1000, "S2")];
  const one = media({ title });
  const [ok] = judge([prop({ speaker_id: "S1", name: "Raj Gokal", role: "Solana Labs", proof: "sole", confidence: 0.5, quote: title })], { lines: talk(95), media: one });
  expect(ok).toMatchObject({ status: "accepted", name: "Raj Gokal", role: "Solana Labs", source: "description", confidence: 0.85, quote: title });
  expect(verdicts([prop({ speaker_id: "S1", name: "Raj Gokal", proof: "sole", quote: title })], { lines: talk(80), media: one })).toEqual([["rejected", "S1 holds 80% of the talk, under 90%"]]);
  const two = media({ title: "Fireside - Raj Gokal and Anatoly Yakovenko" });
  expect(verdicts([prop({ speaker_id: "S1", name: "Raj Gokal", proof: "sole", quote: two.title! })], { lines: talk(95), media: two })).toEqual([["rejected", "that line does not name exactly one person"]]);
  expect(verdicts([prop({ speaker_id: "S1", name: "Raj Gokal", proof: "sole", quote: "Raj Gokal" })], { lines: talk(95), media: one })).toEqual([["rejected", "quote is not the title or a line of the description"]]);
  expect(verdicts([prop({ speaker_id: "S1", name: "Anatoly Yakovenko", proof: "sole", quote: title })], { lines: talk(95), media: one })).toEqual([["rejected", "that line names Raj Gokal"]]);
  // A title that is about a person, with one voice commenting, does not say that voice is the person.
  for (const about of ["Michael Saylor | Fed Decision", "Raj Gokal: Bitcoin Outlook", "Raj Gokal"]) {
    expect(verdicts([prop({ speaker_id: "S1", name: about.includes("Saylor") ? "Michael Saylor" : "Raj Gokal", proof: "sole", quote: about })], { lines: talk(95), media: media({ title: about }) }))
      .toEqual([["rejected", "that line does not present the person as the speaker"]]);
  }
  for (const by of ["Keynote with Raj Gokal", "Bitcoin Outlook w/ Raj Gokal", "Raj Gokal, Solana Labs", "Closing remarks by Raj Gokal", "Solana Labs (Raj Gokal)"]) {
    expect(verdicts([prop({ speaker_id: "S1", name: "Raj Gokal", proof: "sole", quote: by })], { lines: talk(95), media: media({ title: by }) })).toEqual([["accepted", null]]);
  }
  // A line of the description serves as well as the title.
  const described = media({ title: "Breakpoint keynote", description: "Day one.\nSpeaker: Raj Gokal (Solana Labs)" });
  expect(verdicts([prop({ speaker_id: "S1", name: "Raj Gokal", proof: "sole", quote: "Speaker: Raj Gokal (Solana Labs)" })], { lines: talk(95), media: described })).toEqual([["accepted", null]]);
});

test("one name given to two speakers from the description names neither", () => {
  const chapterLine = "00:25:13 - Katrina Dudley, Franklin Templeton";
  const even = [line(1513, 1900, "S2"), line(1900, 2287, "S3")];
  const out = verdicts([prop({ speaker_id: "S2", proof: "chapter", quote: chapterLine }), prop({ speaker_id: "S3", proof: "chapter", quote: chapterLine })], { lines: even });
  expect(out).toEqual([["rejected", "Katrina Dudley was given to more than one speaker"], ["rejected", "Katrina Dudley was given to more than one speaker"]]);
  // A second, weaker proposal for one speaker loses to the first.
  expect(verdicts([prop({ speaker_id: "S2", proof: "chapter", quote: chapterLine }), prop({ speaker_id: "S2", name: "Katrina Dudley", confidence: 0.75, quote: "Joining us now is Katrina Dudley of Franklin Templeton." })]))
    .toEqual([["accepted", null], ["rejected", "S2 already has a name at 0.80"]]);
});

test("renderVideoWindow shows the video, who spoke how much, and the whole transcript when it fits", () => {
  const roster = [speaker("S1", { name: "Jon Ferro", role: "Host", name_source: "caption", name_confidence: 0.8 }), ...ROSTER.slice(1)];
  const text = renderVideoWindow(SHOW, roster, LINES, 120_000);
  expect(text).toContain("## video\ntitle: Bloomberg Surveillance 12/11/2026");
  expect(text).toContain("## description\nBloomberg Surveillance, hosted by Jonathan Ferro and Lisa Abramowicz.");
  expect(text).toContain("## chapters\n[00:00] US Probing Megaspeed\n[10:00] Trading Diary | Kohls, US CPI\n[25:13] Katrina Dudley, Franklin Templeton");
  expect(text).toContain("S1: Jon Ferro, Host (from caption), 57% of the talk");
  expect(text).toContain("S2: (unnamed), 25% of the talk");
  for (const l of LINES) expect(text).toContain(l.text);
  expect(text).toContain("[26:00 S2] Thanks for having me.");
  expect(text).not.toContain("left out");
});

test("renderVideoWindow keeps the start, each speaker's first lines and the chapter starts of a long recording, under the limit", () => {
  const filler = "and so on and so forth about the market for a good while longer than anyone needs";
  const long: Line[] = [];
  for (let t = 0; t < 7200; t += 10) long.push(line(t, t + 10, t >= 3000 && t < 3040 ? "S7" : t % 20 === 0 ? "S1" : "S2", `line at ${t} ${filler}`));
  const m = media({ title: "Long show", chapters: [{ t0: 0, title: "Open" }, { t0: 5000, title: "Katrina Dudley, Franklin Templeton" }] });
  const text = renderVideoWindow(m, [speaker("S1"), speaker("S2"), speaker("S7")], long, 20_000);
  expect(text.length).toBeLessThanOrEqual(20_000);
  const has = (t: number) => text.includes(`line at ${t} `);
  expect([has(0), has(290), has(310), has(1000)]).toEqual([true, true, false, false]);
  // S7 first speaks at 3000: its first three lines are kept, the fourth is not.
  expect([has(3000), has(3010), has(3020), has(3030)]).toEqual([true, true, true, false]);
  // Within a minute either side of a chapter start.
  expect([has(4930), has(4940), has(5000), has(5050), has(5070)]).toEqual([false, true, true, true, false]);
  expect(text).toContain("left out");
  // A limit too small for even that still holds.
  expect(renderVideoWindow(m, [speaker("S1")], long, 3_000).length).toBeLessThanOrEqual(3_000);
});

// The Breakpoint panel "What Would It Take for the UK to Win in Tech": four cards, the moderator marked.
const person = (name: string, role: string | null, moderator = false): ThumbnailPerson => ({ name, role, handle: null, moderator, photo: null, card: null });
const PANEL = [
  person("Sajid Javid", "Former Chancellor of the Exchequer"),
  person("Sue Gray", "Baroness Gray of Tottenham"),
  person("Ed Vaizey", "The Rt Hon. the Lord Vaizey of Didcot, House of Lords"),
  person("Farhaj Mayan", "Co-Founder, Forma", true),
];
const panelLines = (): Line[] => [
  line(0, 30, "S2", "we have Sir Sajid Baroness Sue Gray and Lord Ed Vasey"),
  line(30, 60, "S1", "thank you it is a pleasure"),
  line(60, 90, "S3", "I think the UK can win"),
  line(90, 120, "S4", "I agree with Ed"),
  line(120, 150, "S2", "Ed Vasey what would it take"),
  line(150, 180, "S3", "skills and capital"),
];

test("bareName drops the honorifics before a name, and spelling is corrected through them", () => {
  expect(bareName("Lord Ed Vaizey")).toBe("Ed Vaizey");
  expect(bareName("The Rt Hon. Sajid Javid")).toBe("Sajid Javid");
  // Two words are a name, whatever the first one is.
  expect(bareName("Lord Vaizey")).toBe("Lord Vaizey");
  expect(correctSpelling("Lord Ed Vasey", ["Ed Vaizey"])).toBe("Ed Vaizey");
  expect(correctSpelling("Ross Kempsall", ["Ross Kempsell", "Boris Johnson"])).toBe("Ross Kempsell");
  expect(onThumbnail("Sir Sajid Javid", PANEL)?.name).toBe("Sajid Javid");
  expect(onThumbnail("Lord Ed Vasey", PANEL)?.name).toBe("Ed Vaizey");
  expect(onThumbnail("Rishi Sunak", PANEL)).toBeNull();
  expect(listedPeople(media(), PANEL)).toEqual(["Sajid Javid", "Sue Gray", "Ed Vaizey", "Farhaj Mayan"]);
});

test("the thumbnail's moderator is named from a line of theirs; nobody else on it is", () => {
  const lines = panelLines();
  const ctx = { lines, speakers: ["S1", "S2", "S3", "S4"].map((id) => speaker(id)), talk: talkOf(lines), media: media(), floor: 0.7, thumbnail: PANEL };
  const quote = "we have Sir Sajid Baroness Sue Gray and Lord Ed Vasey";
  const [mod, notTheirs, notMod, offThumb] = judgeVideoProposals([
    prop({ speaker_id: "S2", name: "Farhaj Mayan", proof: "thumbnail", confidence: 0.9, quote }),
    prop({ speaker_id: "S1", name: "Farhaj Mayan", proof: "thumbnail", confidence: 0.9, quote }),
    prop({ speaker_id: "S3", name: "Ed Vaizey", proof: "thumbnail", confidence: 0.9, quote: "skills and capital" }),
    prop({ speaker_id: "S4", name: "Rishi Sunak", proof: "thumbnail", confidence: 0.9, quote: "I agree with Ed" }),
  ], ctx);
  expect([mod!.status, mod!.name, mod!.role, mod!.confidence, mod!.source]).toEqual(["accepted", "Farhaj Mayan", "Co-Founder, Forma", 0.8, "thumbnail"]);
  expect([notTheirs!.status, notTheirs!.reason]).toEqual(["rejected", "that line is not S1's"]);
  expect([notMod!.status, notMod!.reason]).toEqual(["rejected", "Ed Vaizey is not the thumbnail's moderator; anyone else needs a quote"]);
  expect([offThumb!.status, offThumb!.reason]).toEqual(["rejected", "that name is not on the thumbnail"]);
  // A name heard in the transcript takes the thumbnail's spelling.
  const [heard] = judgeVideoProposals([prop({ speaker_id: "S3", name: "Ed Vasey", proof: "quote", confidence: 0.85, quote: "Ed Vasey what would it take" })], ctx);
  expect([heard!.status, heard!.name]).toEqual(["accepted", "Ed Vaizey"]);
});

test("thumbnailNames takes the thumbnail's spelling and role, then names the last voice on stage", () => {
  const lines = panelLines();
  const roster = [
    speaker("S1", { name: "Sajid Javid", role: "guest", name_source: "transcript", name_confidence: 0.9, name_quote: "q1" }),
    speaker("S2", { name: "Farhaj Mayan", role: "Co-Founder, Forma", name_source: "thumbnail", name_confidence: 0.8 }),
    speaker("S3", { name: "Ed Vaizey", role: null, name_source: "transcript", name_confidence: 0.85, name_quote: "q3" }),
    speaker("S4"),
  ];
  expect(thumbnailNames(roster, lines, PANEL)).toEqual([
    { speakerId: "S1", name: "Sajid Javid", role: "Former Chancellor of the Exchequer", confidence: 0.9, quote: "q1" },
    { speakerId: "S3", name: "Ed Vaizey", role: "The Rt Hon. the Lord Vaizey of Didcot, House of Lords", confidence: 0.85, quote: "q3" },
    { speakerId: "S4", name: "Sue Gray", role: "Baroness Gray of Tottenham", confidence: 0.75,
      quote: "The thumbnail shows 4 people, and the other voices on stage are S1 Sajid Javid, S2 Farhaj Mayan, S3 Ed Vaizey." },
  ]);
  // A caption name is never touched, but it holds its person.
  const captioned = roster.map((s) => (s.speaker_id === "S1" ? { ...s, name_source: "caption" as const } : s));
  expect(thumbnailNames(captioned, lines, PANEL).map((n) => n.speakerId)).toEqual(["S3", "S4"]);
  // A heard name the card spells and titles the same way is still confirmed by it, so Fiber can make its person.
  const same = roster.map((s) => (s.speaker_id === "S1" ? { ...s, role: "Former Chancellor of the Exchequer" } : s));
  expect(thumbnailNames(same, lines, PANEL)[0]).toEqual({ speakerId: "S1", name: "Sajid Javid", role: "Former Chancellor of the Exchequer", confidence: 0.9, quote: "q1" });
  // Two voices left: nothing is guessed.
  const two = roster.map((s) => (s.speaker_id === "S3" ? speaker("S3") : s));
  expect(thumbnailNames(two, lines, PANEL).map((n) => n.speakerId)).toEqual(["S1"]);
  // A fifth voice on stage: the thumbnail does not show everyone, so the last voice is not named.
  const five = [...lines, line(180, 230, "S5", "a question from the floor")];
  expect(thumbnailNames([...roster, speaker("S5")], five, PANEL).map((n) => n.speakerId)).toEqual(["S1", "S3"]);
  // A voice holding a name that is not on the thumbnail breaks the count.
  const other = roster.map((s) => (s.speaker_id === "S1" ? { ...s, name: "Rishi Sunak" } : s));
  expect(thumbnailNames(other, lines, PANEL).map((n) => n.speakerId)).toEqual(["S3"]);
  expect(thumbnailNames(roster, lines, [])).toEqual([]);
});

test("renderVideoWindow lists the thumbnail's people", () => {
  const out = renderVideoWindow(media({ title: "UK tech" }), [speaker("S2", { name: "Farhaj Mayan", name_source: "thumbnail" })], panelLines(), 10_000, [
    { ...PANEL[3]!, handle: "@farhaj" }, PANEL[0]!,
  ]);
  expect(out).toContain("## thumbnail\nFarhaj Mayan, Co-Founder, Forma (@farhaj) [moderator]\nSajid Javid, Former Chancellor of the Exchequer\n\n## speakers");
  expect(out).toContain("S2: Farhaj Mayan (from thumbnail)");
  expect(renderVideoWindow(media(), [], panelLines(), 10_000)).not.toContain("## thumbnail");
});
