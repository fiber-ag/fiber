import type { Media, Speaker, ThumbnailPerson } from "../contracts";
import { locateQuote } from "./evidence";
import type { Line } from "./lines";
import { fixed, type Judged, mentionsName, resolveId } from "./naming";
import { mmss, renderLine } from "./window";

/**
 * Naming the speakers of a recording, once, when all of it has been heard. Beside the transcript there is what the
 * publisher wrote about the video: its title, description and chapters. A name still needs proof that code can check:
 * a transcript line that says it, a chapter line the speaker's talk falls in, or a title that names the one voice of
 * a talk. A list of hosts in a description proves nothing about which voice is whose.
 */

// Words that make a capitalised phrase an organisation, an event or a show rather than a person. The first row is the
// list in src/videos/captions.ts; the second is what news channels put in titles and tags.
const NOT_A_PERSON = new Set([
  "foundation", "labs", "inc", "inc.", "protocol", "network", "capital", "ventures", "summit", "keynote", "panel", "solana", "breakpoint", "update", "livestream", "recap", "day", "webinar", "finance", "talk", "tech", "product", "workshop", "session", "demo", "platform", "mobile", "the", "of", "and", "with",
  "bloomberg", "surveillance", "cnbc", "news", "markets", "market", "live", "tv", "television", "show", "podcast", "daily", "report", "street", "wall", "yahoo", "business", "radio", "money", "crypto", "bitcoin", "fed", "federal", "reserve", "bank", "stocks", "stock", "economy", "interview", "fireside", "speaker", "host", "guest",
]);
const MULTI_SPEAKER = /[,&|]|\s(?:and|x)\s|panel/i;

/** A person's name is 2 to 4 capitalised words with no digits and no organisation word. */
export function personName(raw: string): string | null {
  const name = raw.trim().replace(/\s+/g, " ");
  if (MULTI_SPEAKER.test(name)) return null;
  const words = name.split(" ");
  if (words.length < 2 || words.length > 4) return null;
  if (!words.every((w) => /^\p{Lu}[\p{L}'.-]*$/u.test(w)) || words.some((w) => NOT_A_PERSON.has(w.toLowerCase()))) return null;
  return name;
}

const tidy = (text: string): string => text.trim().replace(/\s+/g, " ");
const descriptionLines = (media: Media): string[] => (media.description ?? "").split("\n").map(tidy).filter((l) => l !== "");

export interface Chapter {
  t0: number;
  /** Where the next chapter starts, or the video ends; null when neither is known. */
  t1: number | null;
  title: string;
  /** The description line the chapter was written as, or its title when the description has no such line. */
  line: string;
  person: { name: string; role: string | null } | null;
}

// "1:02:03", "02:03", optionally in brackets, then an optional separator, then the chapter's title.
const TIMED = /^[\[(]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])]?\s*[-–—:|]?\s*(.+)$/;
const seconds = (stamp: string): number => stamp.split(":").reduce((total, part) => total * 60 + Number(part), 0);

/** "Name, Firm", "Name (Firm)" or "Name - Firm". A title with no such shape is a topic, whatever its capitals. */
function personOf(title: string): Chapter["person"] {
  const shapes = [/^([^,]+),\s*(.+)$/, /^(.+?)\s*\(([^()]+)\)$/, /^(.+?)\s+[-–—]\s+(.+)$/];
  for (const shape of shapes) {
    const m = shape.exec(tidy(title));
    const name = m ? personName(m[1]!) : null;
    if (name && m![2]!.trim() !== "") return { name, role: tidy(m![2]!) };
  }
  return null;
}

/** The video's chapters: YouTube's own when it has them, else the timed lines of the description. */
export function chaptersOf(media: Media): Chapter[] {
  const lines = descriptionLines(media);
  const timed = lines.flatMap((line) => {
    const m = TIMED.exec(line);
    return m ? [{ t0: seconds(m[1]!), title: tidy(m[2]!), line }] : [];
  });
  const starts = media.chapters.length > 0
    ? media.chapters.map((c) => {
        const title = tidy(c.title);
        return { t0: c.t0, title, line: timed.find((t) => t.title === title)?.line ?? lines.find((l) => l.endsWith(title) && l !== title && TIMED.test(l)) ?? title };
      })
    : timed;
  const sorted = [...starts].sort((a, b) => a.t0 - b.t0);
  return sorted.map((c, i) => ({ ...c, t1: sorted[i + 1]?.t0 ?? media.duration_s ?? null, person: personOf(c.title) }));
}

/** The chapters that are a person's segment: "00:25:13 - Katrina Dudley, Franklin Templeton". */
export function chapterPeople(media: Media): { t0: number; t1: number | null; name: string; role: string | null; line: string }[] {
  return chaptersOf(media).flatMap((c) => (c.person ? [{ t0: c.t0, t1: c.t1, name: c.person.name, role: c.person.role, line: c.line }] : []));
}

/** Everyone the publisher names in a form code can read: the thumbnail's people, the people of the chapters, and tags that are a person's name. */
export function listedPeople(media: Media, thumbnail: ThumbnailPerson[] = []): string[] {
  const all = [...thumbnail.map((p) => p.name), ...chapterPeople(media).map((c) => c.name), ...media.tags.flatMap((t) => personName(t) ?? [])];
  const seen = new Set<string>();
  return all.filter((name) => !seen.has(name.toLowerCase()) && seen.add(name.toLowerCase()));
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

// Words said or printed before a name that are not part of it: "Lord Ed Vaizey", "Sir Sajid Javid", "the Rt Hon.".
const HONORIFICS = new Set(["lord", "lady", "sir", "dame", "baroness", "baron", "dr", "dr.", "prof", "prof.", "professor", "mr", "mr.", "mrs", "mrs.", "ms", "ms.", "rep", "rep.", "sen", "sen.", "the", "rt", "rt.", "hon", "hon."]);

/** The name without the honorifics in front of it. */
export function bareName(name: string): string {
  const parts = tidy(name).split(" ");
  while (parts.length > 2 && HONORIFICS.has(parts[0]!.toLowerCase())) parts.shift();
  return parts.join(" ");
}

const ends = (name: string): { first: string; last: string } | null => {
  const parts = bareName(name).toLowerCase().split(" ");
  return parts.length < 2 ? null : { first: parts[0]!, last: parts.at(-1)! };
};

/**
 * A name as speech recognition heard it, in the publisher's spelling: taken only when exactly one listed person has the
 * same first name and a last name within two letters (one letter for a last name under six letters, none under four:
 * Barr is not Burry), or, failing that, is the only one with that last name and a first name that is a short form of
 * the other. Anything less sure leaves the name as it was.
 */
export function correctSpelling(name: string, listed: string[]): string {
  const said = ends(name);
  if (!said) return name;
  const people = listed.flatMap((l) => {
    const e = ends(l);
    return e ? [{ name: l, ...e }] : [];
  });
  const letters = (a: string, b: string): number => (Math.max(a.length, b.length) < 4 ? 0 : Math.max(a.length, b.length) < 6 ? 1 : 2);
  const close = people.filter((p) => p.first === said.first && editDistance(p.last, said.last) <= letters(p.last, said.last));
  if (close.length === 1) return close[0]!.name;
  if (close.length > 1) return name;
  const family = people.filter((p) => p.last === said.last);
  const short = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a) || editDistance(a, b) <= 2;
  return family.length === 1 && short(family[0]!.first, said.first) ? family[0]!.name : name;
}

export interface Talk {
  total: number;
  /** Seconds this speaker talks between t0 and t1. */
  inRange(t0: number, t1: number): number;
}

/** How long each speaker talks, from the transcript's lines. Labels must already be resolved to survivors. */
export function talkOf(lines: Line[]): Record<string, Talk> {
  const spans = new Map<string, { t0: number; t1: number }[]>();
  for (const l of lines) if (l.speaker_id !== null && l.t1 > l.t0) spans.set(l.speaker_id, [...(spans.get(l.speaker_id) ?? []), { t0: l.t0, t1: l.t1 }]);
  return Object.fromEntries([...spans].map(([id, own]) => [id, {
    total: own.reduce((sum, s) => sum + (s.t1 - s.t0), 0),
    inRange: (t0: number, t1: number) => own.reduce((sum, s) => sum + Math.max(0, Math.min(s.t1, t1) - Math.max(s.t0, t0)), 0),
  }]));
}

export interface VideoProposal {
  speaker_id: string;
  name: string;
  role: string | null;
  /** What proves the name: a transcript line, a chapter line of the description, the title of a one-voice talk, or the line a thumbnail's moderator moderates with. */
  proof: "quote" | "chapter" | "sole" | "thumbnail";
  confidence: number;
  quote: string;
}

export type JudgedVideo = Judged & { source: "transcript" | "description" | "thumbnail" };

// A chapter's speaker must hold at least this much of the talk in its range; a talk's one voice this much of all of it.
const CHAPTER_SHARE = 0.5;
const SOLE_SHARE = 0.9;
// How sure a name proved by the description is. Below a clear self-introduction, above being addressed by name.
const CHAPTER_CONFIDENCE = 0.8;
const SOLE_CONFIDENCE = 0.85;
// The thumbnail's moderator, from a line of theirs that moderates; the last voice left for the last person the thumbnail shows.
const MODERATOR_CONFIDENCE = 0.8;
const LAST_CONFIDENCE = 0.75;
// A voice with less of the talk than this is applause, a voice-over or a clip, not one of the people on stage.
const STAGE_SHARE = 0.05;

const percent = (share: number): string => `${Math.round(share * 100)}%`;
export const sameName = (a: string, b: string): boolean => bareName(a).toLowerCase() === bareName(b).toLowerCase();

/** The thumbnail person a name is, in the thumbnail's spelling; null when it is nobody on it, or could be two of them. */
export function onThumbnail(name: string, thumbnail: ThumbnailPerson[]): ThumbnailPerson | null {
  const exact = thumbnail.filter((p) => sameName(p.name, name));
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) return null;
  const spelt = correctSpelling(name, thumbnail.map((p) => p.name));
  return thumbnail.find((p) => p.name === spelt) ?? null;
}

// A first name heard wrong ("Harney" for Hani, "Salima" for Selim, as a host hands over) is the printed person whose
// first name is closest: the same first letter, at most this share of its letters apart, and nobody printed as close.
const HEARD_SHARE = 0.5;

/** The printed person whose first name a heard word is, misheard or not; null when none is close or two are as close. */
export function heardAs(word: string, roster: ThumbnailPerson[]): ThumbnailPerson | null {
  const w = word.toLowerCase();
  if (w.length < 3) return null;
  const close = roster.flatMap((p) => {
    const first = bareName(p.name).toLowerCase().split(" ")[0]!;
    if (first.length < 3 || first[0] !== w[0]) return [];
    const d = editDistance(first, w);
    return d / Math.max(first.length, w.length) <= HEARD_SHARE ? [{ p, d }] : [];
  });
  const best = Math.min(...close.map((c) => c.d));
  const top = close.filter((c) => c.d === best);
  return top.length === 1 ? top[0]!.p : null;
}

/**
 * Whether the quote says a printed person's first name as heard: a capitalised word, not the first of its sentence (so
 * not "Hand it over"), that heardAs takes to the person the name is. "And Harney, I want to bring you in" says Hani Kablawi.
 */
function saysPrinted(quote: string, name: string, roster: ThumbnailPerson[]): boolean {
  const person = onThumbnail(name, roster);
  if (!person) return false;
  return [...quote.matchAll(/\p{L}[\p{L}'-]*/gu)].some((m) => {
    const before = quote.slice(0, m.index).trimEnd();
    return /^\p{Lu}/u.test(m[0]) && before !== "" && !/[.!?]$/.test(before) && heardAs(m[0], roster)?.name === person.name;
  });
}

/**
 * The printed person a name is: as onThumbnail, or, for a name of one word ("James", as a host says it), the one person
 * printed with that first name, or failing that the one whose first name it is as heard (heardAs). Two printed people of
 * that first name make it nobody.
 */
export function onRoster(name: string, roster: ThumbnailPerson[]): ThumbnailPerson | null {
  const found = onThumbnail(name, roster);
  if (found) return found;
  const parts = bareName(name).toLowerCase().split(" ");
  if (parts.length !== 1 || parts[0]!.length < 2) return null;
  const firsts = roster.filter((p) => bareName(p.name).toLowerCase().split(" ")[0] === parts[0]);
  if (firsts.length > 1) return null;
  return firsts[0] ?? heardAs(parts[0]!, roster);
}

/** The people a title or description line names, read off its parts. */
function peopleIn(line: string): string[] {
  return line.split(/\s+[-–—]\s+|[(),&|:]|\s+(?:and|with|w\/|by|x|feat\.?|ft\.?|featuring|vs\.?)\s+/i).flatMap((part) => personName(part) ?? []);
}

/**
 * Whether a title or description line presents the person as the one speaking: "with Raj Gokal", "by Raj Gokal",
 * "Speaker: Raj Gokal", or the name beside a firm, "Raj Gokal (Solana Labs)", "Raj Gokal, Solana Labs", "Solana Labs
 * (Raj Gokal)". A line that only has the name ("Michael Saylor | Fed Decision") may be about the person, with someone
 * else talking.
 */
function presentsSpeaker(line: string, name: string): boolean {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return [
    `(?:\\bwith|\\bw/|\\bby|\\bfeat\\.?|\\bft\\.?|\\bfeaturing|\\bspeaker:?|\\bhost:?|\\bguest:?|\\bkeynote:)\\s+${n}(?![\\p{L}])`,
    `${n}\\s*\\(\\s*[^()\\s]`,
    `${n},\\s*\\S`,
    `\\(\\s*${n}\\s*(?:[-–—]|\\))`,
  ].some((p) => new RegExp(p, "iu").test(line));
}

/** Whether the quote holds a name that the description's spelling corrects to `name`: "I'm John Farrow" for Jonathan Ferro. */
function saysAs(quote: string, name: string, listed: string[]): boolean {
  const said = quote.match(/[\p{L}'-]+/gu) ?? [];
  return said.some((w, i) => i + 1 < said.length && sameName(correctSpelling(`${w} ${said[i + 1]}`, listed), name) && listed.some((l) => sameName(l, name)));
}

/**
 * The evidence check for a recording's names. Every proof is checked against what is stored: a quote must be a line
 * of the transcript that says the name, a chapter must be a chapter of this video whose range the speaker holds, and
 * a sole speaker must be nearly the only voice of a video whose title presents one person as its speaker. Names take the publisher's
 * spelling where it is certain whose name was meant. One name proved from the description for two speakers proves
 * neither.
 */
export function judgeVideoProposals(
  proposals: VideoProposal[],
  ctx: { lines: Line[]; speakers: Speaker[]; talk: Record<string, Talk>; media: Media; floor: number; thumbnail?: ThumbnailPerson[] },
): JudgedVideo[] {
  const { lines, speakers, talk, media, floor } = ctx;
  const thumbnail = ctx.thumbnail ?? [];
  const present = new Set(lines.flatMap((l) => (l.speaker_id === null ? [] : [l.speaker_id])));
  const held = new Map(speakers.map((s) => [s.speaker_id, s.name === null ? null : (s.name_confidence ?? 0)]));
  const kept = new Map(speakers.filter(fixed).map((s) => [s.speaker_id, s.promo ? "is a promo voice" : s.name_source === "caption" ? "has a caption name" : "has a known voice"]));
  const listed = listedPeople(media, thumbnail);
  const chapters = chaptersOf(media);
  const written = [...(media.title ? [tidy(media.title)] : []), ...descriptionLines(media)];
  const allTalk = Object.values(talk).reduce((sum, t) => sum + t.total, 0);

  const judged = proposals.map((p): JudgedVideo => {
    const id = p.speaker_id;
    const quote = tidy(p.quote);
    const source = p.proof === "quote" ? ("transcript" as const) : p.proof === "thumbnail" ? ("thumbnail" as const) : ("description" as const);
    const base = { speakerId: id, name: p.name, role: p.role, confidence: p.confidence, quote: p.quote, quoteVerified: false, source };
    const reject = (reason: string, over: Partial<JudgedVideo> = {}): JudgedVideo => ({ ...base, ...over, status: "rejected", reason });
    const accept = (over: Partial<JudgedVideo>): JudgedVideo => {
      const out = { ...base, ...over };
      const current = held.get(id) ?? null;
      if (current !== null && current >= out.confidence) return { ...out, status: "rejected", reason: `${id} already has a name at ${current.toFixed(2)}` };
      held.set(id, out.confidence);
      return { ...out, status: "accepted", reason: null };
    };
    if (!present.has(id)) return reject(`${id} does not speak in the transcript`);
    if (kept.has(id)) return reject(`${id} ${kept.get(id)}`);

    if (p.proof === "quote") {
      const quoteVerified = locateQuote(lines, p.quote) !== null;
      if (!quoteVerified) return reject("quote not in the transcript");
      if (p.confidence < floor) return reject(`confidence ${p.confidence.toFixed(2)} is below the floor ${floor.toFixed(2)}`, { quoteVerified });
      const name = correctSpelling(p.name, listed);
      if (!mentionsName(p.quote, p.name) && !mentionsName(p.quote, name) && !saysAs(p.quote, name, listed) && !saysPrinted(p.quote, name, thumbnail)) {
        return reject("quote does not contain the name", { quoteVerified });
      }
      return accept({ name, quoteVerified });
    }

    if (p.proof === "thumbnail") {
      const person = onThumbnail(p.name, thumbnail);
      if (!person) return reject("that name is not on the thumbnail");
      if (!person.moderator) return reject(`${person.name} is not the thumbnail's moderator; anyone else needs a quote`);
      const at = locateQuote(lines, p.quote);
      if (!at) return reject("quote not in the transcript");
      if (at.speaker_id !== id) return reject(`that line is not ${id}'s`, { quoteVerified: true });
      if (p.confidence < floor) return reject(`confidence ${p.confidence.toFixed(2)} is below the floor ${floor.toFixed(2)}`, { quoteVerified: true });
      return accept({ name: person.name, role: person.role ?? p.role, confidence: MODERATOR_CONFIDENCE, quoteVerified: true });
    }

    if (p.proof === "chapter") {
      const chapter = chapters.find((c) => c.line === quote || c.title === quote);
      if (!chapter) return reject("quote is not a chapter of the description");
      if (!chapter.person) return reject("that chapter names no person", { quoteVerified: true });
      const person = chapter.person;
      if (!sameName(p.name, person.name) && !sameName(correctSpelling(p.name, [person.name]), person.name)) return reject(`that chapter names ${person.name}`, { quoteVerified: true });
      const t1 = chapter.t1 ?? Number.POSITIVE_INFINITY;
      const inside = talk[id]?.inRange(chapter.t0, t1) ?? 0;
      const everyone = Object.values(talk).reduce((sum, t) => sum + t.inRange(chapter.t0, t1), 0);
      const share = everyone > 0 ? inside / everyone : 0;
      if (share < CHAPTER_SHARE) return reject(`${id} holds ${percent(share)} of the talk in that chapter, under half`, { quoteVerified: true });
      // A host talks in every chapter; the guest of one talks mostly there.
      if (inside <= (talk[id]?.total ?? 0) - inside) return reject(`${id} talks more outside that chapter than in it`, { quoteVerified: true });
      return accept({ name: person.name, role: person.role ?? p.role, confidence: CHAPTER_CONFIDENCE, quote: chapter.line, quoteVerified: true });
    }

    const share = allTalk > 0 ? (talk[id]?.total ?? 0) / allTalk : 0;
    if (share < SOLE_SHARE) return reject(`${id} holds ${percent(share)} of the talk, under 90%`);
    if (!written.includes(quote)) return reject("quote is not the title or a line of the description");
    const people = peopleIn(quote);
    if (people.length !== 1) return reject("that line does not name exactly one person", { quoteVerified: true });
    if (!sameName(p.name, people[0]!) && !sameName(correctSpelling(p.name, people), people[0]!)) return reject(`that line names ${people[0]}`, { quoteVerified: true });
    if (!presentsSpeaker(quote, people[0]!)) return reject("that line does not present the person as the speaker", { quoteVerified: true });
    return accept({ name: people[0]!, confidence: SOLE_CONFIDENCE, quote, quoteVerified: true });
  });

  // The description cannot say which of two voices a name belongs to.
  const owners = new Map<string, Set<string>>();
  for (const j of judged) {
    if (j.status !== "accepted" || j.source === "transcript") continue;
    owners.set(j.name.toLowerCase(), (owners.get(j.name.toLowerCase()) ?? new Set()).add(j.speakerId));
  }
  return judged.map((j) =>
    j.status === "accepted" && j.source !== "transcript" && (owners.get(j.name.toLowerCase())?.size ?? 0) > 1
      ? { ...j, status: "rejected", reason: `${j.name} was given to more than one speaker` }
      : j,
  );
}

const byId = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });
const DESCRIPTION_MAX = 6000;
const TAGS_MAX = 30;
// What is kept of a transcript too long to send whole: its opening, each voice's first lines, and the minute either
// side of each chapter start. That is where people are introduced.
const OPENING_S = 300;
const FIRST_LINES = 3;
const AROUND_CHAPTER_S = 60;

export interface ThumbnailName {
  speakerId: string;
  name: string;
  role: string | null;
  confidence: number;
  quote: string;
}

const named = (s: Speaker): boolean => s.merged_into === null && !s.promo && s.name !== null;

/**
 * What the thumbnail settles once the naming call is done, in code. A name already proved by the transcript or the
 * description that is a person on the thumbnail takes the thumbnail's spelling and role. Then, when the thumbnail shows
 * as many people as the video has voices on stage (each with at least 5% of the talk), every one of them but one holds a
 * different thumbnail name and the last voice holds none, that voice is the last person. A caption name or a known voice
 * is never changed, but counts as a voice that holds its name.
 */
export function thumbnailNames(speakers: Speaker[], lines: Line[], thumbnail: ThumbnailPerson[]): ThumbnailName[] {
  if (thumbnail.length === 0) return [];
  const out: ThumbnailName[] = [];
  const holder = new Map<string, ThumbnailPerson>();
  for (const s of speakers.filter(named)) {
    const person = onRoster(s.name!, thumbnail);
    if (!person) continue;
    holder.set(s.speaker_id, person);
    if (s.name_source !== "transcript" && s.name_source !== "description") continue;
    // The card confirms the name even when it changes nothing: the name becomes the thumbnail's, so Fiber may make the
    // person and store the card's photo and role on them (a name heard only in speech never makes a person).
    const role = person.role ?? s.role;
    out.push({ speakerId: s.speaker_id, name: person.name, role, confidence: s.name_confidence ?? LAST_CONFIDENCE, quote: s.name_quote ?? "" });
  }

  const talk = talkOf(lines);
  const allTalk = Object.values(talk).reduce((sum, t) => sum + t.total, 0);
  const rows = new Map(speakers.map((s) => [s.speaker_id, s]));
  const stage = Object.keys(talk).sort(byId).filter((id) => !rows.get(id)?.promo && allTalk > 0 && talk[id]!.total / allTalk >= STAGE_SHARE);
  if (stage.length !== thumbnail.length) return out;
  const unnamed = stage.filter((id) => !rows.get(id)?.name);
  const held = stage.flatMap((id) => (holder.has(id) ? [holder.get(id)!.name] : []));
  // Every other voice on stage must hold a different person of the thumbnail; a name from anywhere else breaks the count.
  if (unnamed.length !== 1 || held.length !== stage.length - 1 || new Set(held).size !== held.length) return out;
  const left = thumbnail.filter((p) => !held.includes(p.name));
  if (left.length !== 1) return out;
  const person = left[0]!;
  const others = stage.filter((id) => id !== unnamed[0]).map((id) => `${id} ${holder.get(id)!.name}`);
  out.push({
    speakerId: unnamed[0]!, name: person.name, role: person.role, confidence: LAST_CONFIDENCE,
    quote: `The thumbnail shows ${thumbnail.length} people, and the other voices on stage are ${others.join(", ")}.`,
  });
  return out;
}

/** The lines with labels resolved to survivors, as the judge and the renderer need them. */
export function resolveLines(lines: Line[], speakers: Speaker[]): Line[] {
  return lines.map((l) => (l.speaker_id === null ? l : { ...l, speaker_id: resolveId(speakers, l.speaker_id) }));
}

/** The user message: the sections agents/prompts/name-video names, in this order, never longer than maxChars. */
export function renderVideoWindow(media: Media, roster: Speaker[], lines: Line[], maxChars: number, thumbnail: ThumbnailPerson[] = []): string {
  const talk = talkOf(lines);
  const allTalk = Object.values(talk).reduce((sum, t) => sum + t.total, 0);
  const rows = new Map(roster.map((s) => [s.speaker_id, s]));
  const speakers = Object.keys(talk).sort(byId).map((id) => {
    const row = rows.get(id);
    const share = `${percent(allTalk > 0 ? talk[id]!.total / allTalk : 0)} of the talk`;
    if (row?.promo) return `${id}: (promo voice-over, not a person), ${share}`;
    if (!row?.name) return `${id}: (unnamed), ${share}`;
    const who = `${id}: ${row.name}${row.role ? `, ${row.role}` : ""}`;
    if (row.name_source === "caption") return `${who} (from caption), ${share}`;
    if (row.name_source === "voiceprint") return `${who} (known voice), ${share}`;
    if (row.name_source === "thumbnail") return `${who} (from thumbnail), ${share}`;
    return `${who} (confidence ${(row.name_confidence ?? 0).toFixed(2)}), ${share}`;
  });
  const chapters = chaptersOf(media);
  const video = [
    `title: ${media.title ?? "(none)"}`,
    ...(media.channel ? [`channel: ${media.channel}`] : []),
    ...(media.duration_s !== null ? [`length: ${mmss(media.duration_s)}`] : []),
  ];
  const description = (media.description ?? "").trim().slice(0, DESCRIPTION_MAX);
  const head = [
    `## video\n${video.join("\n")}`,
    `## description\n${description || "(none)"}`,
    ...(chapters.length > 0 ? [`## chapters\n${chapters.map((c) => `[${mmss(c.t0)}] ${c.title}`).join("\n")}`] : []),
    ...(media.tags.length > 0 ? [`## tags\n${media.tags.slice(0, TAGS_MAX).join(", ")}`] : []),
    ...(thumbnail.length > 0
      ? [`## thumbnail\n${thumbnail.map((p) => `${p.name}${p.role ? `, ${p.role}` : ""}${p.handle ? ` (${p.handle})` : ""}${p.moderator ? " [moderator]" : ""}`).join("\n")}`]
      : []),
    `## speakers\n${speakers.join("\n") || "(none)"}`,
    "## transcript\n",
  ].join("\n\n");

  const rendered = lines.map((l) => renderLine(l));
  const budget = maxChars - head.length;
  const whole = rendered.join("\n");
  if (whole.length <= budget) return head + whole;

  const heard = new Map<string, number>();
  const keep = lines.map((l) => {
    const n = l.speaker_id === null ? FIRST_LINES : (heard.get(l.speaker_id) ?? 0);
    if (l.speaker_id !== null) heard.set(l.speaker_id, n + 1);
    return l.t0 < OPENING_S || n < FIRST_LINES || chapters.some((c) => l.t0 >= c.t0 - AROUND_CHAPTER_S && l.t0 <= c.t0 + AROUND_CHAPTER_S);
  });
  const out: string[] = [];
  let used = 0;
  let skipped = 0;
  const gap = (n: number): string => `[... ${n} lines left out ...]`;
  for (let i = 0; i < lines.length; i++) {
    if (!keep[i]) {
      skipped++;
      continue;
    }
    const next = [...(skipped > 0 ? [gap(skipped)] : []), rendered[i]!];
    const size = next.reduce((sum, s) => sum + s.length + 1, 0);
    // Room is always left to say how much was dropped from the end.
    if (used + size + gap(lines.length).length + 1 > budget) {
      skipped += lines.length - i;
      break;
    }
    out.push(...next);
    used += size;
    skipped = 0;
  }
  if (skipped > 0) out.push(gap(skipped));
  return (head + out.join("\n")).slice(0, Math.max(0, maxChars));
}
