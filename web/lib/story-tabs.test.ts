import assert from "node:assert/strict";
import { test } from "node:test";
import type { Brief } from "../../src/brief-types.ts";
import type { ClaimView } from "./claims.ts";
import { storySpeakers } from "./voices.ts";
import { opinionsOf, parseStoryTab, peekOf, timelineUpdates, sourcesOf, storyHref, STORY_TABS, timelineOf, timelineWindow, sourceGroups } from "./story-tabs.ts";

type Ev = { episode: string; url?: string; kind?: string; source?: string; at: string; quote?: string; t0?: number | null; relays?: string };

function claim(id: string, at: string, o: { kind?: ClaimView["kind"]; speaker?: string; evidence?: Ev[] } = {}): ClaimView {
  return {
    id, statement: `statement ${id}`, kind: o.kind ?? "opinion", stance: null, certainty: "likely", condition: null, target: null,
    prediction: null, target_time: null, first_said_at: at, status: "live", merged_into: null,
    speakers: o.speaker ? [{ entity_id: `p:${o.speaker.toLowerCase()}`, name: o.speaker, image: null, headline: null }] : [],
    voices: o.speaker ? 1 : 0, entities: [],
    evidence: (o.evidence ?? []).map((e, i) => ({
      span_id: `${id}-${i}`, quote: e.quote ?? "", attribution: "primary", said_at: e.at, t0: e.t0 ?? null,
      episode: { id: e.episode, kind: e.kind ?? "article", source_id: e.source ?? "coindesk", title: `Title ${e.episode}`, url: e.url ?? `https://x.example/${e.episode}` },
      re_report_of: e.relays ?? null,
    })),
    merged_from: [], events: [], supports: [], attacks: [], supported_by: [], attacked_by: [], moves: [],
  };
}

const brief = (views: Brief["views"]): Brief => ({ headline: "H", timeline: [], views, open_questions: [] });

test("each tab has its own link, People on the bare story", () => {
  assert.deepEqual(STORY_TABS.map((t) => t.label), ["People", "Context", "Timeline", "Sources"]);
  assert.equal(parseStoryTab("timeline"), "timeline");
  assert.equal(parseStoryTab("nope"), "opinions");
  assert.equal(parseStoryTab(null), "opinions");
  assert.equal(storyHref("7", "sources"), "/stories/7?tab=sources");
  assert.equal(storyHref("7", "overview"), "/stories/7?tab=overview");
  assert.equal(storyHref("7"), "/stories/7");
});

test("speaker cards group matching evidence and prefer direct opinions to relays", () => {
  const at = "2026-12-09T10:00:00.000000Z";
  const make = (id: string, speaker: string) => {
    const c = claim(id, at, { speaker, evidence: [{ episode: id, at, quote: "My view." }] });
    c.evidence[0].speaker_id = c.speakers[0].entity_id!;
    return c;
  };
  const relay = make("1", "Ann");
  relay.evidence[0].re_report_of = "other";
  const wrong = make("2", "Bob");
  wrong.evidence[0].speaker_id = "p:ann";
  const groups = storySpeakers([relay, wrong, make("3", "Ann")]);
  assert.deepEqual(groups.map(posts => posts.map(p => p.claim.id)), [["3", "1"]]);
  assert.equal(groups[0][0].quote, "My view.");
  assert.equal(groups[0][1].quote, undefined);
  assert.deepEqual(storySpeakers([wrong, claim("4", at)]), []);
});

test("Opinions groups the brief's views by issue with who said each cited claim, in their own quoted words and where", () => {
  const claims = [
    claim("1", "2026-12-09T10:00:00.000000Z", { speaker: "Ann", evidence: [{ episode: "e1", at: "2026-12-09T10:00:00.000000Z", quote: " up only " }] }),
    claim("2", "2026-12-10T10:00:00.000000Z", { speaker: "Bob", evidence: [{ episode: "e2", at: "2026-12-10T10:00:00.000000Z" }] }),
    claim("3", "2026-12-11T10:00:00.000000Z", { speaker: "Cy", evidence: [{ episode: "e3", at: "2026-12-11T10:00:00.000000Z" }] }),
    claim("4", "2026-12-11T11:00:00.000000Z", { evidence: [{ episode: "e3", at: "2026-12-11T11:00:00.000000Z" }] }),
  ];
  const b = brief([
    { stance: "bearish", text: "Bob doubts it", claims: ["2"] },
    { stance: "bullish", text: "Ann is in", claims: ["1", "99"] },
  ]);
  b.open_questions.push({ text: "Is it working?", claims: ["1", "2"] });
  const got = opinionsOf(b, claims);
  assert.deepEqual(got.groups.map((s) => s.issue), ["Is it working?"]);
  const [ann] = got.groups[0].views[1].said;
  assert.deepEqual([ann.speaker?.name, ann.quote, ann.source?.url], ["Ann", "up only", "https://x.example/e1"]);
  assert.equal(got.groups[0].views[1].said.length, 1, "a cited claim no longer live is not shown as said");
  assert.equal(got.groups[0].views[0].said[0].quote, null, "no quote kept: nothing is put in quotation marks");
  assert.deepEqual(got.others.map((o) => o.claim), ["3"], "voiced claims no view cites; an unvoiced one is not a voice");

  const unsorted = opinionsOf(null, claims);
  assert.deepEqual(unsorted.groups, []);
  assert.deepEqual(unsorted.others.map((o) => o.claim), ["3", "2", "1"], "with no brief every voice shows, newest first");
});

test("Timeline runs oldest first under each day and includes predictions", () => {
  const claims = [
    claim("3", "2026-12-10T09:00:00.000000Z", { kind: "prediction" }),
    claim("1", "2026-12-09T23:00:00.000000Z"),
    claim("2", "2026-12-10T08:00:00.000000Z", { kind: "fact" }),
  ];
  assert.deepEqual(timelineOf(claims).map((d) => [d.day, d.said.map((s) => s.claim)]), [["2026-12-09", ["1"]], ["2026-12-10", ["2", "3"]]]);
});

test("timeline groups only adjacent statements from one speaker, time and source", () => {
  const at = "2026-12-10T09:00:00.000000Z";
  const items = ["Ann", "Ann", "Bob", "Bob", "Bob"].map((speaker, i) =>
    claim(String(i), i === 4 ? at.replace("09:", "10:") : at, { speaker, evidence: [{ episode: i < 3 ? "a" : "b", at }] }));
  const updates = timelineUpdates(timelineOf(items)[0].said);
  assert.deepEqual(updates.map(group => group.map(a => a.claim)), [["0", "1"], ["2"], ["3"], ["4"]]);
});

test("Sources lists each link once across a recording's windows, earliest first, at its first cited moment, and marks pure relays", () => {
  const stream = { episode: "talk", url: "https://youtube.com/watch?v=v", kind: "stream", source: "bankless-live" };
  const claims = [
    claim("1", "2026-12-10T10:00:00.000000Z", { evidence: [{ ...stream, at: "2026-12-10T10:05:00.000000Z", t0: 300 }, { episode: "wire", at: "2026-12-10T12:00:00.000000Z", relays: "s9" }] }),
    claim("2", "2026-12-10T09:00:00.000000Z", { evidence: [{ ...stream, episode: "talk-window-2", at: "2026-12-10T10:01:00.000000Z", t0: 60 }] }),
  ];
  const got = sourcesOf(claims);
  assert.deepEqual(got.map((s) => [s.title, s.url, s.claims, s.relayed]), [
    ["Title talk-window-2", "https://youtube.com/watch?v=v&t=60", ["1", "2"], false],
    ["Title wire", "https://x.example/wire", ["1"], true],
  ]);
  assert.equal(got[0].at, "2026-12-10T10:01:00.000000Z");
});

test("a brief line's peek shows each cited live claim's reports once, originals first, with the words kept and a recording's moment", () => {
  // The shape of story 118's line on miner revenue (claim 8423): one article cited by two spans, and two reports that relay another.
  const turkish = "https://coinmuhendisi.com/blog/bitcoinde-yeni-dusus-riski-madenci-gelirleri-tarihi-dipte";
  const byId = new Map([
    claim("8423", "2026-12-11T13:30:01.000000Z", { evidence: [
      { episode: "e1", url: turkish, source: "coingecko-news", at: "2026-12-11T13:30:01.000000Z", quote: "" },
      { episode: "e1", url: turkish, source: "coingecko-news", at: "2026-12-11T13:30:01.000000Z", quote: " günlük gelir yaklaşık 21 dolara düştü " },
      { episode: "e2", url: "https://www.theblock.co/news/hashprice", source: "theblock", at: "2026-12-11T17:00:11.000000Z", quote: "has fallen to a record low", relays: "38363" },
      { episode: "e3", url: "https://lookonchain.com/feeds/85476", source: "coingecko-news", at: "2026-12-12T01:21:36.000000Z", quote: "Glassnode data shows", relays: "38363" },
    ] }),
    claim("113", "2026-12-04T10:47:40.000000Z", { evidence: [
      { episode: "s1", url: "https://www.youtube.com/watch?v=QB5BNdBFujE", kind: "stream", source: "bloomberg-live", at: "2026-12-04T10:47:40.000000Z", t0: 15704.44, quote: "they're basically cash flow negative" },
    ] }),
  ].map((c) => [c.id, c]));

  const peek = peekOf(["8423", "113", "8423", "404"], byId)!;
  assert.deepEqual(peek.claims, [{ id: "8423", statement: "statement 8423" }, { id: "113", statement: "statement 113" }], "each live claim once; a claim no longer live drops out");
  assert.deepEqual(peek.sources.map((s) => [s.url, s.quote, s.relayed]), [
    ["https://www.youtube.com/watch?v=QB5BNdBFujE&t=15704", "they're basically cash flow negative", false],
    [turkish, "günlük gelir yaklaşık 21 dolara düştü", false],
    ["https://www.theblock.co/news/hashprice", "has fallen to a record low", true],
    ["https://lookonchain.com/feeds/85476", "Glassnode data shows", true],
  ], "originals first, earliest first; the article cited twice shows once, with its kept words");
  assert.deepEqual([peek.sources[0].offset, peek.sources[0].name, peek.sources[0].title], [15704.44, "Bloomberg Live", "Title s1"]);
  assert.equal(peek.sources[1].offset, null, "an article has no moment to start at");
  assert.equal(peekOf(["404"], byId), null, "nothing live behind the line: no peek, plain text");
  assert.equal(peekOf([], byId), null);
});

test("an article preview skips a repeated headline and unrelated navigation", () => {
  const at = "2026-12-06T10:00:00Z";
  const c = claim("1", at, { evidence: [{ episode: "1", at, quote: "Bitcoin mining costs" }] });
  c.evidence[0].episode.title = "Data: Bitcoin mining costs";
  const byId = new Map([["1", c]]);
  assert.equal(peekOf(["1"], byId)!.sources[0].quote, null);
  const lead = "Bitcoin mining costs rose this week as operators reported higher power prices.";
  const articles = new Map([[c.evidence[0].episode.url, "Other articles from this publisher\n" + lead]]);
  assert.equal(peekOf(["1"], byId, articles)!.sources[0].quote, lead);
});

test("a 24-hour activity link excludes the left edge, includes the right and preserves sub-millisecond precision", () => {
  const from = "2026-12-10T18:00:00.000Z", to = "2026-12-11T18:00:00.000Z";
  const window = timelineWindow(from, to);
  assert.ok(window);
  const claims = [claim("1", from), claim("2", to), claim("3", "2026-12-10T18:00:00.000001Z"), claim("4", "2026-12-11T18:00:00.000001Z")];
  assert.deepEqual(timelineOf(claims, true, window).flatMap(d => d.said.map(s => s.claim)), ["2", "3"]);
  assert.equal(timelineWindow(to, from), null);
  assert.equal(timelineWindow([""], to), null);
  assert.equal(timelineWindow("2026-02-31T18:00:00Z", "2026-03-04T18:00:00Z"), null);
});

test("questions connect only to the reports that cite them and distinguish direct evidence from relays", () => {
  const at = "2026-12-10T01:00:00Z";
  const news = claim("1", at, { evidence: [{episode:"original", at}, {episode:"copy", at, relays:"orig"}] });
  const b = brief([]);
  b.open_questions.push({ text: "Who spoke? We are checking.", claims:["1"] });
  const [[question, reports]] = sourceGroups(b, [news], false);
  assert.equal(question, "Who spoke?");
  assert.deepEqual(reports.map(s => [s.firsthand, s.relayed]).sort(), [[false,true],[true,false]]);
  assert.equal(sourceGroups(b, [news], true)[0][0], "Earliest first");
});
