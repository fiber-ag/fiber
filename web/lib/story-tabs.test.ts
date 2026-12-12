import assert from "node:assert/strict";
import { test } from "node:test";
import type { Brief } from "../../src/brief-types.ts";
import type { ClaimView } from "./claims.ts";
import { opinionsOf, parseStoryTab, predictionsOf, sourcesOf, storyHref, STORY_TABS, timelineOf } from "./story-tabs.ts";

type Ev = { episode: string; url?: string; kind?: string; source?: string; at: string; quote?: string; t0?: number | null; relays?: string };

function claim(id: string, at: string, o: { kind?: ClaimView["kind"]; speaker?: string; evidence?: Ev[] } = {}): ClaimView {
  return {
    id, statement: `statement ${id}`, kind: o.kind ?? "opinion", stance: null, certainty: "likely", condition: null, target: null,
    prediction: null, target_time: null, first_said_at: at, status: "live", merged_into: null,
    speakers: o.speaker ? [{ entity_id: `p:${o.speaker.toLowerCase()}`, name: o.speaker, image: null }] : [],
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

test("each tab has its own link, Overview the bare story", () => {
  assert.deepEqual(STORY_TABS.map((t) => t.label), ["Overview", "Opinions", "Timeline", "Predictions", "Sources"]);
  assert.equal(parseStoryTab("timeline"), "timeline");
  assert.equal(parseStoryTab("nope"), "overview");
  assert.equal(parseStoryTab(null), "overview");
  assert.equal(storyHref("7", "sources"), "/stories/7?tab=sources");
  assert.equal(storyHref("7"), "/stories/7");
});

test("Opinions sorts the brief's views by stance with who said each cited claim, in their own quoted words and where", () => {
  const claims = [
    claim("1", "2026-12-09T10:00:00.000000Z", { speaker: "Ann", evidence: [{ episode: "e1", at: "2026-12-09T10:00:00.000000Z", quote: " up only " }] }),
    claim("2", "2026-12-10T10:00:00.000000Z", { speaker: "Bob", evidence: [{ episode: "e2", at: "2026-12-10T10:00:00.000000Z" }] }),
    claim("3", "2026-12-11T10:00:00.000000Z", { speaker: "Cy", evidence: [{ episode: "e3", at: "2026-12-11T10:00:00.000000Z" }] }),
    claim("4", "2026-12-11T11:00:00.000000Z", { evidence: [{ episode: "e3", at: "2026-12-11T11:00:00.000000Z" }] }),
  ];
  const got = opinionsOf(brief([
    { stance: "bearish", text: "Bob doubts it", claims: ["2"] },
    { stance: "bullish", text: "Ann is in", claims: ["1", "99"] },
  ]), claims);
  assert.deepEqual(got.stances.map((s) => s.stance), ["bullish", "bearish"]);
  const [ann] = got.stances[0].views[0].said;
  assert.deepEqual([ann.speaker?.name, ann.quote, ann.source?.url], ["Ann", "up only", "https://x.example/e1"]);
  assert.equal(got.stances[0].views[0].said.length, 1, "a cited claim no longer live is not shown as said");
  assert.equal(got.stances[1].views[0].said[0].quote, null, "no quote kept: nothing is put in quotation marks");
  assert.deepEqual(got.others.map((o) => o.claim), ["3"], "voiced claims no view cites; an unvoiced one is not a voice");

  const unsorted = opinionsOf(null, claims);
  assert.deepEqual(unsorted.stances, []);
  assert.deepEqual(unsorted.others.map((o) => o.claim), ["3", "2", "1"], "with no brief every voice shows, newest first");
});

test("Timeline runs oldest first under each day; Predictions keeps only predictions", () => {
  const claims = [
    claim("3", "2026-12-10T09:00:00.000000Z", { kind: "prediction" }),
    claim("1", "2026-12-09T23:00:00.000000Z"),
    claim("2", "2026-12-10T08:00:00.000000Z", { kind: "fact" }),
  ];
  assert.deepEqual(timelineOf(claims).map((d) => [d.day, d.said.map((s) => s.claim)]), [["2026-12-09", ["1"]], ["2026-12-10", ["2", "3"]]]);
  assert.deepEqual(predictionsOf(claims).map((c) => c.id), ["3"]);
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
