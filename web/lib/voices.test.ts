import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClaimView } from "./claims.ts";
import { groupTalks } from "./posts.ts";
import { pairViews, voiceDetail, voicePost } from "./voices.ts";

function claim(name: string, side: "bullish" | "bearish", topic = "Bitcoin"): ClaimView {
  const at = "2026-12-01T12:00:00Z";
  const speaker = "p:" + name;
  return {
    id: name,
    statement: "The analyst described market conditions.",
    kind: "opinion",
    certainty: "likely",
    stance: { entity_id: topic, value: side },
    condition: null,
    target: null,
    prediction: null,
    target_time: null,
    first_said_at: at,
    status: "live",
    merged_into: null,
    voices: 1,
    speakers: [{ entity_id: speaker, name, image: null, headline: null }],
    entities: [{ id: topic, name: topic, type: "asset", image: null, tradable: true }],
    evidence: [
      {
        span_id: "1",
        speaker_id: speaker,
        speaker_name: name,
        quote: "Bitcoin will recover.",
        attribution: "primary",
        said_at: at,
        t0: 47,
        episode: { id: "1", kind: "stream", source_id: "talk", title: "Interview", url: "https://example.org/watch?v=1" },
        re_report_of: null,
      },
    ],
    merged_from: [],
    events: [],
    supports: [],
    attacks: [],
    supported_by: [],
    attacked_by: [],
    moves: [],
  };
}

test("a first-hand quote links to the speaker's exact moment", () => {
  const post = voicePost(claim("Sam", "bullish"));
  assert.equal(post?.quote, "Bitcoin will recover.");
  assert.equal(post?.source?.href, "https://example.org/watch?v=1&t=47");
});

test("reported claims, fragments and another person's words stay out of quotation marks", () => {
  const c = claim("Sam", "bullish");
  for (const change of [
    { attribution: "reported" },
    { quote: "could end up" },
    { speaker_id: "p:other" },
    { re_report_of: "5" },
  ]) {
    const post = voicePost({ ...c, evidence: [{ ...c.evidence[0], ...change }] });
    assert.ok(post);
    assert.equal(post.quote, undefined);
  }
  assert.equal(voicePost(c, "p:other"), null);
});

test("a comparison needs two people with opposing stances on one instrument within 30 days", () => {
  const up = voicePost(claim("Sam", "bullish"))!;
  const down = voicePost(claim("Jo", "bearish"))!;
  assert.deepEqual(
    pairViews([up, down]).map((p) => [p.topic.name, p.bullish.person.name, p.bearish.person.name]),
    [["Bitcoin", "Sam", "Jo"]],
  );
  for (const other of [
    voicePost(claim("Sam", "bearish"))!,
    voicePost(claim("Jo", "bullish"))!,
    voicePost(claim("Jo", "bearish", "Ether"))!,
    { ...down, at: "2026-10-01T00:00:00Z" },
  ]) {
    assert.deepEqual(pairViews([up, other]), []);
  }
});

test("speaker sessions include direct videos and exclude other speakers and secondhand coverage", () => {
  const c = claim("Sam", "bullish");
  const e = c.evidence[0];
  const person = { id: "p:Sam", name: "Sam" };
  const video = { ...e, episode: { ...e.episode, id: "2", kind: "article", source_id: "studio-yt" } };
  const sessions = groupTalks([{ ...c, evidence: [e, video] }], person);
  assert.deepEqual(
    sessions.map((s) => s.id),
    ["1", "2"],
  );
  assert.equal(sessions[1].quotes[0].claim.evidence[0].episode.id, "2");
  assert.equal(sessions[0].quotes[0].url, "https://example.org/watch?v=1&t=47");
  for (const change of [{ attribution: "reported" }, { speaker_id: "p:Jo" }, { re_report_of: "4" }]) {
    assert.deepEqual(groupTalks([{ ...c, evidence: [{ ...e, ...change }] }], person), []);
  }
  assert.equal(groupTalks([{ ...c, evidence: [video] }]).length, 0);
});

test("voice detail pairs the headline quote with its source and keeps relays separate", () => {
  const c = claim("Sam", "bullish");
  const original = c.evidence[0];
  const relay = { ...original, span_id: "2", re_report_of: original.span_id, quote: "A second outlet reports the call." };
  c.evidence = [relay, original];
  assert.deepEqual(voiceDetail(c), { quote: original.quote, lead: original, additional: [relay] });
  c.speakers.push(...claim("Jo", "bearish").speakers);
  assert.equal(voiceDetail(c).quote, undefined);
  c.evidence = [];
  assert.equal(voiceDetail(c).lead, undefined);
});

test("provider, publisher and time come from the evidence selected for the post", () => {
  const c = claim("Sam", "bullish");
  const video = c.evidence[0];
  video.episode.url = "https://www.youtube.com/watch?v=1";
  const article = {
    ...video, span_id: "2", said_at: "2026-12-02T05:00:00Z",
    episode: { ...video.episode, kind: "article", source_id: "coingecko-news", url: "https://www.coindesk.com/story" },
  };
  c.evidence = [{ ...article, attribution: "reported" }, video];
  const recording = voicePost(c);
  assert.equal(recording?.sourceId, "talk");
  assert.equal(recording?.source?.label, "YouTube · 00:47");
  c.evidence = [article];
  const post = voicePost(c);
  assert.equal(post?.sourceId, "coingecko-news");
  assert.equal(post?.source?.href, article.episode.url);
  assert.equal(post?.at, article.said_at);
});
