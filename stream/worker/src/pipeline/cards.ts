import type { Speaker, ThumbnailPerson } from "../contracts";
import type { CardFrame } from "../repositories/cards";
import type { Line } from "./lines";
import { bareName, onRoster, sameName } from "./video-naming";

// Code only. A recording often opens on a card that prints who is on stage (photo, name, role) while nobody talks yet,
// so the caption band's test (the person caption over the voice that talks under it) cannot use it. The box sends the
// whole pictures whose text changed (card.frame); this picks the few worth a vision call, turns what they print into
// the run's printed roster beside the thumbnail's people, and names a voice from a card's timing.

// Two to four capitalised words in a row ("Ray Dalio", "SALIMA HASSAN"). A slide title passes too; the vision call
// tells a person from a title, this only keeps a call from being made on a picture whose text names nobody.
const NAME_RUN = /(?:^|[^\p{L}])\p{Lu}[\p{L}'’.-]+(?:\s+\p{Lu}[\p{L}'’.-]+){1,3}/u;
// The local OCR often reads a card's name without its space: on the ADFW card of 2026-12 it read "RayDalio
// Founder&Mentor BridgewaterAssociates". Two capitalised words run together count as two words.
const GLUED = /\p{Lu}\p{Ll}+\p{Lu}\p{Ll}+/u;

/** Whether a picture's text could print a person's name, so its picture is worth keeping. */
export function nameLike(ocr: string): boolean {
  return NAME_RUN.test(ocr) || GLUED.test(ocr);
}

const tokens = (s: string): Set<string> => new Set(s.toUpperCase().match(/[A-Z0-9]{2,}/g) ?? []);
function similar(a: Set<string>, b: Set<string>): boolean {
  const union = new Set([...a, ...b]).size;
  return union > 0 && [...a].filter((x) => b.has(x)).length / union >= 0.5;
}

// Words seen on this many other pictures are the set (a stage banner from each camera), not a card shown once.
const SCENERY = 3;

/**
 * The kept frames worth a vision call, at most max, earliest first. A frame whose words are those of a frame chosen
 * before it is the same card again, and one whose words come back on SCENERY other pictures is the set. A frame already
 * read counts against max, so a second pass reads nothing new.
 */
export function chooseCards(frames: CardFrame[], max: number): CardFrame[] {
  const words = frames.map((f) => tokens(f.ocrText));
  const chosen: { frame: CardFrame; words: Set<string> }[] = [];
  frames.forEach((frame, i) => {
    if (!frame.kept || chosen.length >= max) return;
    const w = words[i]!;
    if (chosen.some((c) => similar(c.words, w))) return;
    if (words.filter((other, j) => j !== i && similar(other, w)).length >= SCENERY) return;
    chosen.push({ frame, words: w });
  });
  return chosen.map((c) => c.frame);
}

/** A read card: the people it prints, from when it showed (t0) until the next picture changed (t1, null when none did). */
export interface PrintedCard {
  t0: number;
  t1: number | null;
  people: ThumbnailPerson[];
}

/** The frames read as printing someone, each until the next frame the box sent. */
export function cardSpans(frames: CardFrame[]): PrintedCard[] {
  return frames.flatMap((f, i) => (f.people && f.people.length > 0 ? [{ t0: f.t, t1: frames[i + 1]?.t ?? null, people: f.people }] : []));
}

/**
 * The people the publisher printed: the thumbnail's, then each card's, once per person (a card adds a role, handle or
 * moderator tag the thumbnail lacked). A card printing more than maxPeople is a programme, not the people on stage.
 */
export function printedRoster(thumbnail: ThumbnailPerson[], cards: PrintedCard[], maxPeople: number): ThumbnailPerson[] {
  const out = [...thumbnail];
  for (const card of cards) {
    if (card.people.length > maxPeople) continue;
    for (const p of card.people) {
      const i = out.findIndex((o) => sameName(o.name, p.name));
      if (i < 0) out.push(p);
      else out[i] = { ...out[i]!, role: out[i]!.role ?? p.role, handle: out[i]!.handle ?? p.handle, moderator: out[i]!.moderator || p.moderator };
    }
  }
  return out;
}

export interface CardName { speakerId: string; name: string; role: string | null; confidence: number; quote: string }

// A card's timing is weaker proof than a quote: it ranks with the last voice left on the thumbnail.
const CARD_CONFIDENCE = 0.75;
// Less talk than this after a card is a clip or the end of the video, not someone starting to speak.
const MIN_TALK_S = 10;

const clock = (t: number): string => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Each voice's seconds in the first talkS seconds of talk from t on, and how much talk that was. */
function talkAfter(lines: Line[], t: number, talkS: number): { seconds: Record<string, number>; total: number; t1: number } {
  const seconds: Record<string, number> = {};
  let total = 0;
  let t1 = t;
  for (const l of [...lines].sort((a, b) => a.t0 - b.t0)) {
    if (l.speaker_id === null || l.t1 <= t) continue;
    const take = Math.min(l.t1 - Math.max(l.t0, t), talkS - total);
    if (take <= 0) continue;
    seconds[l.speaker_id] = (seconds[l.speaker_id] ?? 0) + take;
    total += take;
    t1 = Math.max(l.t0, t) + take;
    if (total >= talkS) break;
  }
  return { seconds, total, t1 };
}

/**
 * Who a card of one person names, by when it showed: the voice that holds share of the first talkS seconds of talk from
 * the card on. Not when that voice says the person's name in that talk (a host introducing a guest), not for a voice a
 * caption, a known voice or the thumbnail already named someone else, and not for a person another voice holds. One
 * voice given two people, or one person given two voices, names neither.
 */
export function cardTimeNames(
  speakers: Speaker[], lines: Line[], cards: PrintedCard[], roster: ThumbnailPerson[], cfg: { talkS: number; share: number },
): CardName[] {
  const rows = new Map(speakers.map((s) => [s.speaker_id, s]));
  const holderOf = (person: ThumbnailPerson): string | null =>
    speakers.find((s) => s.merged_into === null && s.name !== null && onRoster(s.name, roster)?.name === person.name)?.speaker_id ?? null;
  const found: (CardName & { person: string })[] = [];
  for (const card of cards) {
    if (card.people.length !== 1) continue;
    const person = onRoster(card.people[0]!.name, roster) ?? card.people[0]!;
    const talk = talkAfter(lines, card.t0, cfg.talkS);
    if (talk.total < Math.min(MIN_TALK_S, cfg.talkS)) continue;
    const [top, held] = Object.entries(talk.seconds).sort((a, b) => b[1] - a[1])[0]!;
    const share = Math.round((held / talk.total) * 100) / 100;
    const row = rows.get(top);
    if (share < cfg.share || row?.promo) continue;
    if (row?.name && onRoster(row.name, roster)?.name !== person.name) continue;
    const holder = holderOf(person);
    if (holder !== null && holder !== top) continue;
    const words = bareName(person.name).split(" ").filter((w) => w.length >= 3).map(escape);
    const says = new RegExp(`\\b(?:${words.join("|")})\\b`, "i");
    if (words.length > 0 && lines.some((l) => l.speaker_id === top && l.t1 > card.t0 && l.t0 < talk.t1 && says.test(l.text))) continue;
    found.push({
      speakerId: top, person: person.name, name: person.name, role: person.role ?? row?.role ?? null, confidence: CARD_CONFIDENCE,
      quote: `The card at ${clock(card.t0)} prints ${person.name}, and ${top} holds ${Math.round(share * 100)}% of the first ${Math.round(talk.total)} s of talk after it.`,
    });
  }
  return found
    .filter((f) => !found.some((g) => (g.speakerId === f.speakerId) !== (g.person === f.person)))
    .filter((f, i, all) => all.findIndex((g) => g.speakerId === f.speakerId) === i)
    .map(({ person: _person, ...name }) => name);
}
