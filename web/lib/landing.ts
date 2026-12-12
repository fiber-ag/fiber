import type { StoryRowView, StoryVoice } from "./stories.ts";

/** The landing's pure model and rules. No database here, so its client parts (the chart, the tag filter) can import it. */

/** One named person's own claim in a story, linked to the claim, as filed (a paraphrase, never a quote). */
export type Perspective = { person: StoryVoice; claim: { id: string; statement: string; at: string } };

/** A Trending story as the landing shows it: its list row, its article pictures (best first) and up to two people's claims. */
export type LandingStory = StoryRowView & { images: string[]; perspectives: Perspective[] };

/** A picture from an article evidencing a story: how many items anywhere carry it, and how many of the story's claims cite it. */
export type ImageCandidate = { url: string; uses: number; claims: number };

/** A person's claim in a story, with how many people voice that claim. */
export type VoicedClaim = Perspective & { voices: number };

/** A tag to filter stories by, and how many stories carry it. */
export type TagFilter = { id: string; name: string; count: number };

/**
 * A picture carried by this many items is a publisher's stock card or logo (a Lookonchain banner sits on hundreds), not
 * the article's own.
 */
export const GENERIC_USES = 5;
const WEB = /^https?:\/\//i;

/**
 * Pictures per story, walking stories in page order: drops generic and non-web URLs, prefers a picture no other article
 * carries, then the one most of the story's claims cite, and never gives one picture to two stories, so a card's
 * fallbacks cannot repeat another card either.
 */
export function pickImages(order: string[], candidates: Map<string, ImageCandidate[]>, per = 3): Map<string, string[]> {
  const taken = new Set<string>();
  const out = new Map<string, string[]>();
  for (const id of order) {
    const urls = (candidates.get(id) ?? [])
      .filter((c) => WEB.test(c.url) && c.uses < GENERIC_USES && !taken.has(c.url))
      .sort((a, b) => a.uses - b.uses || b.claims - a.claims)
      .slice(0, per)
      .map((c) => c.url);
    for (const u of urls) taken.add(u);
    out.set(id, urls);
  }
  return out;
}

/**
 * Up to `n` people and, for each, their latest claim in the story. Only claims one person voices count, so a statement
 * is never shown under a co-voice it does not name; people with more such claims come first.
 */
export function pickPerspectives(rows: VoicedClaim[], n = 2): Perspective[] {
  const by = new Map<string, { latest: Perspective; claims: number }>();
  for (const r of rows) {
    if (r.voices !== 1 || !r.claim.statement.trim()) continue;
    const seen = by.get(r.person.id);
    const latest = { person: r.person, claim: r.claim };
    if (!seen) by.set(r.person.id, { latest, claims: 1 });
    else {
      seen.claims++;
      if (r.claim.at > seen.latest.claim.at) seen.latest = latest;
    }
  }
  return [...by.values()]
    .sort((a, b) => b.claims - a.claims || (a.latest.claim.at < b.latest.claim.at ? 1 : a.latest.claim.at > b.latest.claim.at ? -1 : 0))
    .slice(0, n)
    .map((x) => x.latest);
}

const week = (s: Pick<StoryRowView, "daily">) => s.daily.reduce((a, b) => a + b, 0);

/** Stories by claims in the last 24h, then sources in it, then claims over the week; a story quiet all week drops out. */
export function mostDiscussed<T extends Pick<StoryRowView, "today" | "daily">>(stories: T[]): T[] {
  return stories
    .filter((s) => week(s) > 0)
    .map((s, i) => ({ s, i }))
    .sort((a, b) => b.s.today.claims - a.s.today.claims || b.s.today.sources - a.s.today.sources || week(b.s) - week(a.s) || a.i - b.i)
    .map((x) => x.s);
}

/**
 * The tags the stories carry, so every filter matches at least one story: most stories first, then tags a story leads
 * with (its tags come most claims first) before ones it only touches.
 */
export function tagFilters(stories: Pick<StoryRowView, "tags">[], max = 10): TagFilter[] {
  const by = new Map<string, TagFilter & { lead: number }>();
  for (const s of stories) {
    [...new Map(s.tags.map((t) => [t.id, t])).values()].forEach((t, i) => {
      const f = by.get(t.id);
      if (!f) by.set(t.id, { id: t.id, name: t.name, count: 1, lead: i });
      else {
        f.count++;
        f.lead = Math.min(f.lead, i);
      }
    });
  }
  return [...by.values()]
    .sort((a, b) => b.count - a.count || a.lead - b.lead || a.name.localeCompare(b.name))
    .slice(0, max)
    .map(({ id, name, count }) => ({ id, name, count }));
}

/** The stories carrying `tag`; no tag is every story. */
export const withTag = <T extends { tags: { id: string }[] }>(stories: T[], tag: string | null): T[] =>
  tag ? stories.filter((s) => s.tags.some((t) => t.id === tag)) : stories;

/** The landing's parts: the lead stories, the rest ranked by talk (for the rail), the grid below and its filters. */
export type Landing<T> = { featured: T[]; ranked: T[]; grid: T[]; filters: TagFilter[] };

/**
 * The first `lead` stories lead, in Trending order. The grid holds every other story, so each is reachable once; its
 * filters come from the grid's own stories, so none is empty. The rail ranks all of them: the page hides the lead on show.
 */
export function landingOf<T extends Pick<StoryRowView, "today" | "daily" | "tags">>(stories: T[], lead = 4): Landing<T> {
  const grid = stories.slice(lead);
  return { featured: stories.slice(0, lead), ranked: mostDiscussed(stories), grid, filters: tagFilters(grid) };
}

const DAY = 86_400_000;

/** One point of the activity chart: live claims first said in the 24 hours from `from` to `to` (ms). */
export type ActivityWindow = { n: number; from: number; to: number };

/** `daily` (oldest first, the last entry the 24h up to `asOf`) as windows on the clock. */
export const activityWindows = (daily: number[], asOf: number): ActivityWindow[] =>
  daily.map((n, i) => ({ n, from: asOf - (daily.length - i) * DAY, to: asOf - (daily.length - 1 - i) * DAY }));

/** A count axis for `values`: whole-number ticks from 0, at most four, the top at or above the largest value. */
export function countAxis(values: number[]): { top: number; ticks: number[] } {
  const max = Math.max(1, ...values);
  const rough = max / 3;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max(1, [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= rough) ?? 10 * mag);
  const top = Math.ceil(max / step) * step;
  return { top, ticks: Array.from({ length: top / step + 1 }, (_, i) => i * step) };
}
