import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClaimView } from "./claims.ts";
import { pairViews, voicePost } from "./voices.ts";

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
    speakers: [{ entity_id: speaker, name, image: null }],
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
