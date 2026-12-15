import { expect, test } from "vitest";

import type { Speaker, ThumbnailPerson } from "../src/contracts";
import { cardSpans, cardTimeNames, chooseCards, nameLike, type PrintedCard, printedRoster } from "../src/pipeline/cards";
import type { Line } from "../src/pipeline/lines";
import { heardAs, judgeVideoProposals, onRoster, talkOf, thumbnailNames } from "../src/pipeline/video-naming";
import type { CardFrame } from "../src/repositories/cards";

const person = (name: string, role: string | null = null, moderator = false): ThumbnailPerson => ({ name, role, handle: null, moderator, photo: null, card: null });
const frame = (id: number, t: number, ocrText: string, kept = true, people: ThumbnailPerson[] | null = null): CardFrame => ({ id, t, ocrText, kept, people, callId: null });
const speaker = (speaker_id: string, extra: Partial<Speaker> = {}): Speaker => ({
  speaker_id, first_seen_t: 0, last_seen_t: 0, talk_s: 0, merged_into: null, name: null, role: null, name_confidence: null,
  name_quote: null, name_call_id: null, name_source: null, name_frame_id: null, promo: false, ...extra,
});
let seg = 0;
const line = (t0: number, t1: number, speaker_id: string, text = "and so the markets moved"): Line => ({ segment_id: ++seg, t0, t1, speaker_id, text });
const cfg = { talkS: 60, share: 0.7 };

test("nameLike keeps a picture whose text could print a name, not one of numbers or lower-case words", () => {
  expect(nameLike("The Changing World Order Ray Dalio Founder & Mentor Bridgewater Associates")).toBe(true);
  expect(nameLike("SALIMA KHAN HSBC")).toBe(true);
  // What the box's OCR read on the ADFW card: no space between the words of a name.
  expect(nameLike("ADFW Presentedby ADGM ABUDHABIFINANCEWEEK The Changing World Order RayDalio Founder&Mentor BridgewaterAssociates")).toBe(true);
  expect(nameLike("RayDalio Founder&Mentor")).toBe(true);
  expect(nameLike("ADGM 2025 10:42")).toBe(false);
  expect(nameLike("live market update")).toBe(false);
  expect(nameLike("")).toBe(false);
});

test("chooseCards reads each card once, earliest first, skips the set's recurring banner and stops at the limit", () => {
  const banner = "GLOBAL MARKETS SUMMIT ADGM";
  const frames = [
    frame(1, 0, "The Changing World Order Ray Dalio Founder Mentor"),
    frame(2, 2, "The Changing World Order Ray Dalio Founder Mentor Bridgewater"), // the same card, settled
    frame(3, 9, banner), frame(4, 40, banner), frame(5, 80, banner), frame(6, 120, banner),
    frame(7, 130, "quarterly numbers 2025", false),
    frame(8, 200, "Panel Ann Host Bob Guest"),
    frame(9, 300, "Closing Remarks Cara Third"),
  ];
  expect(chooseCards(frames, 8).map((f) => f.id)).toEqual([1, 8, 9]);
  expect(chooseCards(frames, 2).map((f) => f.id)).toEqual([1, 8]);
});

test("cardSpans shows a read card until the next picture changed", () => {
  const frames = [frame(1, 0, "Ray Dalio", true, [person("Ray Dalio")]), frame(2, 9, "STAGE", false), frame(3, 50, "Ann Host", true, []), frame(4, 60, "Bob Guest", true, [person("Bob Guest")])];
  expect(cardSpans(frames)).toEqual([{ t0: 0, t1: 9, people: [person("Ray Dalio")] }, { t0: 60, t1: null, people: [person("Bob Guest")] }]);
});

test("printedRoster joins the thumbnail's people and each card's once, and leaves out a programme", () => {
  const thumb = [person("Ann Host")];
  const cards: PrintedCard[] = [
    { t0: 0, t1: 9, people: [person("Ann Host", "Editor, The Daily", true), person("Bob Guest", "CEO, Guestco")] },
    { t0: 900, t1: null, people: ["A One", "B Two", "C Three", "D Four", "E Five", "F Six", "G Seven"].map((n) => person(n)) },
  ];
  expect(printedRoster(thumb, cards, 6)).toEqual([person("Ann Host", "Editor, The Daily", true), person("Bob Guest", "CEO, Guestco")]);
});

test("onRoster takes a first name said alone only when one printed person has it", () => {
  const roster = [person("James Smith"), person("Salima Khan"), person("Sara Lee"), person("Sara Cole")];
  expect(onRoster("James", roster)?.name).toBe("James Smith");
  expect(onRoster("salima", roster)?.name).toBe("Salima Khan");
  expect(onRoster("Sara", roster)).toBeNull();
  expect(onRoster("Smith", roster)).toBeNull();
  expect(onRoster("James Smith", roster)?.name).toBe("James Smith");
});

test("a card of one person shown before anyone talks names the voice that talks after it (one speaker)", () => {
  const ray = person("Ray Dalio", "Founder & Mentor, Bridgewater Associates");
  const lines = [line(10, 24, "S1", "Thank you, Your Excellencies, and thank you, Sarah"), line(24, 53, "S1"), line(53, 80, "S1")];
  expect(cardTimeNames([speaker("S1")], lines, [{ t0: 0, t1: 9, people: [ray] }], [ray], cfg)).toEqual([{
    speakerId: "S1", name: "Ray Dalio", role: "Founder & Mentor, Bridgewater Associates", confidence: 0.75,
    quote: "The card at 0:00 prints Ray Dalio, and S1 holds 100% of the first 60 s of talk after it.",
  }]);
});

test("speaker cards between talks name each next speaker (several speakers)", () => {
  const ann = person("Ann Host");
  const bob = person("Bob Guest");
  const lines = [line(5, 95, "S1"), line(96, 98, "S3"), line(105, 190, "S2"), line(190, 195, "S1")];
  const cards = [{ t0: 0, t1: 4, people: [ann] }, { t0: 100, t1: 104, people: [bob] }];
  expect(cardTimeNames([speaker("S1"), speaker("S2"), speaker("S3")], lines, cards, [ann, bob], cfg).map((n) => [n.speakerId, n.name])).toEqual([["S1", "Ann Host"], ["S2", "Bob Guest"]]);
});

test("a card names nobody when its voice introduces the person, is someone else, or is split; or when talk is short", () => {
  const bob = person("Bob Guest");
  const card = { t0: 0, t1: 5, people: [bob] };
  // The host talks over the card and says the guest's name: that is an introduction, not the guest.
  expect(cardTimeNames([speaker("S1"), speaker("S2")], [line(1, 50, "S1", "please welcome Bob Guest to the stage"), line(50, 60, "S2")], [card], [bob], cfg)).toEqual([]);
  // The voice already holds someone else's name from a caption.
  expect(cardTimeNames([speaker("S1", { name: "Cara Third", name_source: "caption" })], [line(1, 70, "S1")], [card], [bob], cfg)).toEqual([]);
  // Nobody holds 70% of the talk after it.
  expect(cardTimeNames([speaker("S1"), speaker("S2")], [line(1, 31, "S1"), line(31, 61, "S2")], [card], [bob], cfg)).toEqual([]);
  // Five seconds of talk is a clip.
  expect(cardTimeNames([speaker("S1")], [line(1, 6, "S1")], [card], [bob], cfg)).toEqual([]);
  // Two cards of two people point at one voice: neither is named.
  const cara = person("Cara Third");
  expect(cardTimeNames([speaker("S1")], [line(1, 200, "S1")], [card, { t0: 100, t1: 101, people: [cara] }], [bob, cara], cfg)).toEqual([]);
  // A card of several people says nothing about timing.
  expect(cardTimeNames([speaker("S1")], [line(1, 70, "S1")], [{ t0: 0, t1: 5, people: [bob, cara] }], [bob, cara], cfg)).toEqual([]);
});

test("a panel card: first names said by the host take the card's spelling, and the last voice is the moderator", () => {
  const roster = [person("Kate Moderator", "Anchor, Bloomberg", true), person("James Smith", "JP Morgan"), person("Harney Patel", "BNY"), person("Salima Khan", "HSBC")];
  const named = (id: string, name: string) => speaker(id, { name, name_source: "transcript", name_confidence: 0.78, name_quote: `q ${id}` });
  const speakers = [speaker("S1"), named("S2", "James"), named("S3", "Harney"), named("S4", "Salima")];
  const lines = [line(10, 30, "S1"), line(30, 90, "S2"), line(90, 150, "S3"), line(150, 210, "S4")];
  expect(thumbnailNames(speakers, lines, roster).map((n) => [n.speakerId, n.name, n.role, n.confidence])).toEqual([
    ["S2", "James Smith", "JP Morgan", 0.78],
    ["S3", "Harney Patel", "BNY", 0.78],
    ["S4", "Salima Khan", "HSBC", 0.78],
    ["S1", "Kate Moderator", "Anchor, Bloomberg", 0.75],
  ]);
});

// c2HqoBQAUNE, 2026-12-14: the card prints Hani Kablawi and Selim Kervanci; the host says "Harney" and "Salima".
const PANEL = [person("Alex Dooler", "Reporter, Bloomberg News", true), person("James Roddy", "JPMorgan"), person("Hani Kablawi", "BNY"), person("Selim Kervanci", "HSBC")];

test("heardAs takes a misheard first name to the one printed person it is close to", () => {
  expect(heardAs("Harney", PANEL)?.name).toBe("Hani Kablawi");
  expect(heardAs("Salima", PANEL)?.name).toBe("Selim Kervanci");
  expect(heardAs("James", PANEL)?.name).toBe("James Roddy");
  expect(heardAs("Alec", PANEL)?.name).toBe("Alex Dooler");
  // Another first letter, too far, too short, or two as close: nobody.
  expect(heardAs("Johnny", PANEL)).toBeNull();
  expect(heardAs("Seriously", PANEL)).toBeNull();
  expect(heardAs("Al", PANEL)).toBeNull();
  expect(heardAs("Sara", [person("Sarah Lee"), person("Sara Cole")])?.name).toBe("Sara Cole");
  expect(heardAs("Dona", [person("Dana Lee"), person("Dina Cole")])).toBeNull();
  expect(onRoster("Salima", PANEL)?.name).toBe("Selim Kervanci");
});

test("a quote that hands over to a misheard first name proves the printed person, not a word that opens a sentence", () => {
  const lines = [
    line(10, 30, "S1", "Hi guys and welcome to this panel discussion. James, I wanted to start with you"),
    line(30, 90, "S2"), line(90, 100, "S1", "Interesting. And Harney, I want to bring you in here."), line(100, 160, "S3"),
    line(160, 170, "S1", "Hand it over to the audience now."), line(170, 230, "S4"),
  ];
  const ctx = { lines, speakers: ["S1", "S2", "S3", "S4"].map((id) => speaker(id)), talk: talkOf(lines), floor: 0.7, thumbnail: PANEL,
    media: { title: "Panel", channel: null, channel_id: null, description: null, chapters: [], tags: [], published_at: null, duration_s: null } };
  const judged = judgeVideoProposals([
    { speaker_id: "S3", name: "Hani Kablawi", role: null, proof: "quote", confidence: 0.8, quote: "Interesting. And Harney, I want to bring you in here." },
    { speaker_id: "S4", name: "Hani Kablawi", role: null, proof: "quote", confidence: 0.8, quote: "Hand it over to the audience now." },
  ], ctx);
  expect(judged.map((j) => [j.speakerId, j.name, j.status, j.reason])).toEqual([
    ["S3", "Hani Kablawi", "accepted", null],
    ["S4", "Hani Kablawi", "rejected", "quote does not contain the name"],
  ]);
});

test("the panel of c2HqoBQAUNE: misheard first names take the card's people, and every voice is named", () => {
  const named = (id: string, name: string) => speaker(id, { name, name_source: "transcript", name_confidence: 0.78, name_quote: `q ${id}` });
  const speakers = [speaker("S1", { name: "Alex Dooler", name_source: "thumbnail", name_confidence: 0.8 }), named("S2", "James"), named("S3", "Harney"), speaker("S4")];
  const lines = [line(10, 30, "S1"), line(30, 90, "S2"), line(90, 150, "S3"), line(150, 210, "S4")];
  expect(thumbnailNames(speakers, lines, PANEL).map((n) => [n.speakerId, n.name, n.role])).toEqual([
    ["S2", "James Roddy", "JPMorgan"], ["S3", "Hani Kablawi", "BNY"], ["S4", "Selim Kervanci", "HSBC"],
  ]);
});
