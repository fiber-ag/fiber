import type { ClaimView } from "./claims.ts";
import { formatClock, sourceName, withStart } from "./format.ts";

/** One outlet that carried a claim, linked to its own report. */
export type Outlet = { name: string; url: string };

/** A quote from a recording, placed by its offset so it opens at the moment it was said. */
export type TalkQuote = { claim: ClaimView; quote: string; t0: number | null; clock: string | null; url: string };

/** One recorded talk or stream, with the quotes Fiber took from it in recording order. */
export type Talk = { id: string; title: string; url: string; sourceId: string; at: string; speakers: ClaimView["speakers"]; quotes: TalkQuote[] };

const KIND_LABEL = { prediction: "Prediction", opinion: "Opinion", fact: "Statement" } as const;

export const kindLabel = (c: ClaimView) => (c.kind ? KIND_LABEL[c.kind] : "Statement");

/** The things (not people) a claim is about: the topics a reader can track. */
export const topicsOf = (c: ClaimView) => c.entities.filter((e) => e.type !== "person");

/**
 * Repeat coverage folded into one post: each outlet once, the one that said it first leading. A quote from a talk
 * counts as its own outlet, so a talk and the articles about it read as "+1 report".
 */
export function outletsOf(c: ClaimView): Outlet[] {
  const seen = new Map<string, Outlet>();
  for (const e of c.evidence) {
    const name = e.episode.kind === "stream" ? sourceName(e.episode.source_id) : sourceName(e.episode.source_id, e.episode.url);
    if (!seen.has(name)) seen.set(name, { name, url: e.t0 !== null && e.episode.kind === "stream" ? withStart(e.episode.url, e.t0) : e.episode.url });
  }
  return [...seen.values()];
}

/** The evidence that places a claim in a recording, when it has one. */
export const talkEvidence = (c: ClaimView) => c.evidence.find((e) => e.episode.kind === "stream");

/** Claims said in recordings, grouped per recording (newest recording first) with quotes in recording order. */
export function groupTalks(claims: ClaimView[], person?: {id: string; name: string}): Talk[] {
  const talks = new Map<string, Talk>();
  for (const claim of claims) {
    for (const e of claim.evidence) {
      if (!e.quote || (e.episode.kind !== "stream" && !(person && e.episode.source_id.endsWith("-yt")))) continue;
      if (person && (e.attribution !== "primary" || e.re_report_of || (e.speaker_id ? e.speaker_id !== person.id : e.speaker_name !== person.name))) continue;
      let talk = talks.get(e.episode.id);
      if (!talk) {
        talk = { id: e.episode.id, title: e.episode.title, url: e.episode.url, sourceId: e.episode.source_id, at: e.said_at, speakers: [], quotes: [] };
        talks.set(e.episode.id, talk);
      }
      if (talk.quotes.some((q) => q.claim.id === claim.id)) continue;
      if (e.said_at < talk.at) talk.at = e.said_at;
      for (const s of claim.speakers) if (!talk.speakers.some((x) => x.name === s.name)) talk.speakers.push(s);
      talk.quotes.push({
        claim: person ? { ...claim, evidence: [e] } : claim,
        quote: e.quote,
        t0: e.t0,
        clock: e.t0 === null ? null : formatClock(e.t0),
        url: e.t0 === null ? e.episode.url : withStart(e.episode.url, e.t0),
      });
    }
  }
  for (const t of talks.values()) t.quotes.sort((a, b) => (a.t0 ?? Infinity) - (b.t0 ?? Infinity));
  return [...talks.values()].sort((a, b) => b.at.localeCompare(a.at));
}

/** The topics a talk covered, each with the first quote that named it. */
export function talkTopics(t: Talk): { id: string; name: string; type: string; quote: string }[] {
  const out = new Map<string, { id: string; name: string; type: string; quote: string }>();
  for (const q of t.quotes) for (const e of topicsOf(q.claim)) if (!out.has(e.id)) out.set(e.id, { id: e.id, name: e.name, type: e.type, quote: q.claim.statement });
  return [...out.values()];
}

/** An .ics file for one all-day reminder on `date` (YYYY-MM-DD), as a data URL any calendar app opens. */
export function reminderHref(date: string, title: string, details: string): string {
  const day = date.replace(/-/g, "");
  const next = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");
  const esc = (s: string) => s.replace(/([\\,;])/g, "\\$1").replace(/\n/g, "\\n");
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fiber//Prediction reminder//EN", "BEGIN:VEVENT",
    `UID:${day}-${encodeURIComponent(title).slice(0, 40)}@fiber`, `DTSTAMP:${day}T000000Z`,
    `DTSTART;VALUE=DATE:${day}`, `DTEND;VALUE=DATE:${next}`, `SUMMARY:${esc(title)}`, `DESCRIPTION:${esc(details)}`,
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  return `data:text/calendar;charset=utf-8,${encodeURIComponent(ics)}`;
}

/** The date windows a topic can be read over; 0 is all time. */
export const WINDOWS = [
  { days: 7, label: "Past 7 days" },
  { days: 30, label: "Past 30 days" },
  { days: 90, label: "Past 90 days" },
  { days: 0, label: "All time" },
] as const;

/** `?days=` as one of the windows; 30 when absent or unknown. */
export function parseDays(raw: string | null): number {
  const n = Number(raw ?? 30);
  return WINDOWS.some((w) => w.days === n) ? n : 30;
}

export function recordingAttribution(c: ClaimView, episodeId: string) {
  const e = c.evidence.find((item) => item.episode.id === episodeId);
  const speaker = c.speakers.find((s) => s.entity_id && s.entity_id === e?.speaker_id);
  const name = speaker?.name || e?.speaker_name;
  if (e?.attribution === "reported") return { label: name ? `Reporting on ${name}` : `Reported by ${sourceName(e.episode.source_id)}`, speaker: null };
  return e?.attribution === "primary" && name
    ? { label: `Speaker · ${name}`, speaker: speaker ?? null }
    : { label: "Speaker unconfirmed", speaker: null };
}

export function formatLabel(c: ClaimView) {
  if (talkEvidence(c)) return "Recording";
  const first = c.evidence[0]?.episode;
  if (!first) return "Statement";
  return first.source_id === "x" ? "Post on X" : "Article";
}

export function speakerOf(c: ClaimView, about: string[]) {
  return c.speakers.find((s) => s.entity_id && about.includes(s.entity_id)) ?? c.speakers[0];
}

/** Consecutive groups keep the feed's global ordering intact. */
export function postGroups(items: ClaimView[], about: string[], profile: boolean) {
  const groups: { key: string; items: ClaimView[] }[] = [];
  for (const c of items) {
    const identity = profile ? topicsOf(c)[0]?.id : speakerOf(c, about)?.entity_id;
    const key = identity ? `${identity}/${c.first_said_at.slice(0, 10)}` : c.id;
    const last = groups.at(-1);
    if (last?.key === key) last.items.push(c);
    else groups.push({ key, items: [c] });
  }
  return groups;
}
