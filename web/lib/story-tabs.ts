import type { Brief } from "../../src/brief-types.ts";
import type { ClaimView } from "./claims.ts";
import { sourceName, withStart } from "./format.ts";

/** A story page's tabs, in order; each is its own link (`?tab=`), people on the bare story URL. */
export const STORY_TABS = [
  { id: "opinions", label: "People" },
  { id: "overview", label: "Context" },
  { id: "timeline", label: "Timeline" },
  { id: "sources", label: "Sources" },
] as const;
export type StoryTab = (typeof STORY_TABS)[number]["id"];

export const parseStoryTab = (raw: string | null | undefined): StoryTab =>
  STORY_TABS.some((t) => t.id === raw) ? (raw as StoryTab) : "opinions";

export const storyHref = (id: string, tab: StoryTab = "opinions") => (tab === "opinions" ? `/stories/${id}` : `/stories/${id}?tab=${tab}`);

/** Where a piece of evidence was said or published, linked to the second for a recording. */
export type SourceLink = { name: string; title: string; url: string; at: string; kind: string };

/** One claim as a reader meets it in a tab: who said it, their own words when a quote was kept, and where. */
export type Attributed = {
  claim: string;
  statement: string;
  at: string;
  speaker: ClaimView["speakers"][number] | null;
  /** The verbatim quote from the evidence; null when none was kept, so the statement shows unquoted. */
  quote: string | null;
  source: SourceLink | null;
};

function linkOf(e: ClaimView["evidence"][number]): SourceLink {
  const stream = e.episode.kind === "stream";
  return {
    name: stream ? sourceName(e.episode.source_id) : sourceName(e.episode.source_id, e.episode.url),
    title: e.episode.title,
    url: stream && e.t0 !== null ? withStart(e.episode.url, e.t0) : e.episode.url,
    at: e.said_at,
    kind: e.episode.kind,
  };
}

/** A claim with its first original evidence (a relay only when nothing else is left). */
export function attribute(c: ClaimView): Attributed {
  const first = c.evidence.find((e) => !e.re_report_of) ?? c.evidence[0];
  const quoted = c.evidence.find((e) => !e.re_report_of && e.quote.trim()) ?? c.evidence.find((e) => e.quote.trim());
  return {
    claim: c.id,
    statement: c.statement,
    at: c.first_said_at,
    speaker: c.speakers.length === 1 ? c.speakers[0] : null,
    quote: quoted?.quote.trim() ?? null,
    source: quoted ? linkOf(quoted) : first ? linkOf(first) : null,
  };
}

/** Only group by questions that actually cite the statement. A shared subject is a
 * useful fallback when a brief doesn't yet connect a question to those speakers. */
function issueFor(brief: Brief | null, claims: ClaimView[], fallback: string) {
  const question = brief?.open_questions.find(q => claims.some(c => q.claims.includes(c.id)));
  if (question) return question.text.split(/(?<=\?)/, 1)[0];
  const subject = claims.flatMap(c => c.entities).find(e =>
    e.type === "person" && !claims.some(c => c.speakers.some(s => s.entity_id === e.id)));
  return subject?.name ?? fallback;
}

export type View = { text: string; point?: string; cites: string[]; said: Attributed[] };

export function opinionsOf(brief: Brief | null, claims: ClaimView[]) {
  const byId = new Map(claims.map((c) => [c.id, c]));
  const cited = new Set<string>();
  const groups = new Map<string, View[]>();
  for (const v of brief?.views ?? []) {
    const linked = v.claims.flatMap(id => byId.get(id) ?? []);
    const key = issueFor(brief, linked, linked.some(c => c.kind === "prediction" || c.condition) ? "Possible outcomes" : "Other perspectives");
    const group = groups.get(key) ?? [];
    group.push({ text: v.text, point: v.point, cites: v.claims, said: linked.map(attribute) });
    groups.set(key, group);
    linked.forEach(c => cited.add(c.id));
  }
  const remaining = newestFirst(claims).filter(c => !cited.has(c.id));
  const isView = (c: ClaimView) => c.kind === "opinion" && c.speakers.some(s => s.entity_id?.startsWith("p:"));
  return {
    groups: [...groups].map(([issue, views]) => ({ issue, views })),
    others: remaining.filter(isView).map(attribute),
    reports: remaining.filter(c => !isView(c)).map(attribute),
  };
}

export type TimelineWindow = { from: string; to: string };

export function timelineWindow(from: unknown, to: unknown): TimelineWindow | null {
  const valid = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/.test(v)
    && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v.slice(0, 10);
  return valid(from) && valid(to) && Date.parse(to) - Date.parse(from) === 86400000 ? { from, to } : null;
}

const micros = (iso: string) => iso.slice(0, 19) + (iso.split(".")[1]?.slice(0, -1) ?? "").padEnd(6, "0");
const newestFirst = (claims: ClaimView[]) =>
  [...claims].sort((a, b) => b.first_said_at.localeCompare(a.first_said_at) || Number(b.id) - Number(a.id));

/** The story as it unfolded: every live claim, under its UTC day. */
export function timelineOf(claims: ClaimView[], latest = false, window: TimelineWindow | null = null): { day: string; said: Attributed[] }[] {
  const days: { day: string; said: Attributed[] }[] = [];
  const sorted = newestFirst(claims);
  for (const c of latest ? sorted : sorted.reverse()) {
    if (window && (micros(c.first_said_at) <= micros(window.from) || micros(c.first_said_at) > micros(window.to))) continue;
    const day = c.first_said_at.slice(0, 10);
    const last = days[days.length - 1];
    if (last?.day === day) last.said.push(attribute(c));
    else days.push({ day, said: [attribute(c)] });
  }
  return days;
}

/** One report or recording behind a brief line, as its peek shows it. */
export type PeekSource = SourceLink & {
  /** The words kept verbatim from it; null when none were. */
  quote: string | null;
  /** Seconds into the recording its link starts at; null for a report. */
  offset: number | null;
  /** Every cited span of it relays another source. */
  relayed: boolean;
};

/** What a brief line rests on: the reports and recordings of the live claims it cites, once per link, and those claims. */
export type Peek = { sources: PeekSource[]; claims: { id: string; statement: string }[] };

/**
 * The peek for a brief line citing `ids`, from the live claims in `byId`: each link once, originals before relays and
 * then earliest first, keeping a span with words kept over one without. Null when no cited claim is live.
 */
export function peekOf(ids: string[], byId: ReadonlyMap<string, ClaimView>, articles?: ReadonlyMap<string, string>): Peek | null {
  const claims = [...new Set(ids)].flatMap((id) => byId.get(id) ?? []);
  if (!claims.length) return null;
  const by = new Map<string, PeekSource>();
  for (const c of claims)
    for (const e of c.evidence) {
      const text = e.quote.trim();
      const quote = text && !e.episode.title?.includes(text) ? text : null;
      const here = { ...linkOf(e), quote, offset: e.episode.kind === "stream" ? e.t0 : null };
      const s = by.get(e.episode.url);
      if (!s) by.set(e.episode.url, { ...here, relayed: !!e.re_report_of });
      else {
        if (!s.quote && quote) Object.assign(s, here);
        if (!e.re_report_of) s.relayed = false;
      }
    }
  const sources = [...by.values()].sort((a, b) => Number(a.relayed) - Number(b.relayed) || a.at.localeCompare(b.at) || a.url.localeCompare(b.url));
  // Extracted pages can start with unrelated site navigation. Use a paragraph that matches the headline.
  for (const source of sources) {
    const article = articles?.get(source.url);
    if (source.quote || !article || !source.title) continue;
    const terms = new Set(source.title.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu));
    const paragraph = article.split(/\n+/).find(line => {
      const lower = line.toLowerCase();
      return line.length > 60 && !source.title.includes(line.trim()) && [...terms].filter(term => lower.includes(term)).length >= 2;
    });
    if (paragraph) source.quote = paragraph.length > 300 ? paragraph.slice(0, 300).replace(/\s+\S*$/, "") + "…" : paragraph.trim();
  }
  return { sources, claims: claims.map((c) => ({ id: c.id, statement: c.statement })) };
}

export function timelineUpdates(items: Attributed[]) {
  const groups: Attributed[][] = [];
  for (const item of items) {
    const group = groups.at(-1);
    const prev = group?.[0];
    if (group && prev && item.source?.url && item.source.url === prev.source?.url &&
        item.at === prev.at && item.speaker?.entity_id === prev.speaker?.entity_id &&
        item.speaker?.name === prev.speaker?.name) {
      group.push(item);
    } else {
      groups.push([item]);
    }
  }
  return groups;
}

/** One original report or recording behind the story, once however many claims cite it. */
export type StorySource = SourceLink & { claims: string[]; relayed: boolean; firsthand: boolean };

/**
 * Every report and recording the story's claims cite, once per link however many windows of a recording it spans,
 * earliest first, linked to its first cited moment. `relayed` marks one whose every cited span relays another source.
 */
export function sourcesOf(claims: ClaimView[]): StorySource[] {
  const by = new Map<string, StorySource>();
  for (const c of claims)
    for (const e of c.evidence) {
      const s = by.get(e.episode.url);
      if (!s) {
        by.set(e.episode.url, { ...linkOf(e), claims: [c.id], relayed: !!e.re_report_of, firsthand: e.attribution === "primary" && !e.re_report_of });
        continue;
      }
      if (!s.claims.includes(c.id)) s.claims.push(c.id);
      if (!e.re_report_of) s.relayed = false;
      if (e.attribution === "primary" && !e.re_report_of) s.firsthand = true;
      if (e.said_at < s.at) Object.assign(s, linkOf(e));
    }
  return [...by.values()].sort((a, b) => a.at.localeCompare(b.at) || a.url.localeCompare(b.url));
}

export function sourceGroups(brief: Brief | null, claims: ClaimView[], chronological: boolean) {
  const byId = new Map(claims.map(c => [c.id, c]));
  const groups = new Map<string, StorySource[]>();
  for (const source of sourcesOf(claims)) {
    const linked = source.claims.flatMap(id => byId.get(id) ?? []);
    const event = brief?.timeline.find(t => t.claims.some(id => source.claims.includes(id)));
    const issue = chronological ? "Earliest first" : issueFor(brief, linked, event?.text ?? linked[0].statement);
    const group = groups.get(issue) ?? [];
    group.push(source);
    groups.set(issue, group);
  }
  return [...groups];
}

export function forecastLabel(c: ClaimView) {
  switch (c.review) {
    case "true": return "Confirmed";
    case "false": return "Disproved";
    case "unresolved": return "Inconclusive";
    case "overdue": return "Past due · No verdict";
    case "open": return c.target_time ? "Open" : "Open · No deadline";
    default: return c.target_time ? "Reported forecast · No review scheduled" : "Scenario · No review scheduled";
  }
}
