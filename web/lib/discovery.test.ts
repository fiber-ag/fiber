import { test } from "node:test";
import assert from "node:assert/strict";
import type { ClaimView } from "./claims.ts";
import { groupMentions, resultType, suggestName } from "./discovery.ts";
import { postGroups, recordingAttribution } from "./posts.ts";

test("a spelling hint needs a single plausible name and never replaces an exact match", () => {
  assert.equal(suggestName("Bitcion", ["Bitcoin"]), "Bitcoin");
  assert.equal(suggestName("Bitcon", ["Bitcoin"]), "Bitcoin");
  assert.equal(suggestName("Bitcoinn", ["Bitcoin"]), "Bitcoin");
  assert.equal(suggestName("Davis", ["David", "Davin"]), null);
  assert.equal(suggestName("Davis", ["David", "DAVIS"]), null);
  assert.equal(suggestName("ETH", ["ETC"]), null);
});

test("quoted searches prefer statements and explicit result tabs take precedence", () => {
  const has = { Stories: true, People: false, Topics: false, Statements: true };
  assert.equal(resultType(undefined, has, true), "Statements");
  assert.equal(resultType("stories", has, true), "Stories");
  assert.equal(resultType(undefined, has, false), "Stories");
  assert.equal(resultType(undefined, { ...has, Stories: false, Statements: false }, true), undefined);
});

function item(id: string, person = "Ann", episode = "a", kind = "article") {
  return { id, first_said_at: "2026-12-10T10:00:00Z",
    speakers: person ? [{ entity_id: person, name: person }] : [],
    evidence: [{ episode: { id: episode, kind }, speaker_id: person, attribution: "primary" }],
  } as unknown as ClaimView;
}

test("repeat coverage groups by voice and report, keeping anonymous statements and recorded moments separate", () => {
  const groups = groupMentions([item("1"), item("2", "Bob"), item("3"), item("4", "Ann", "b"),
    item("5", ""), item("6", ""), item("7","Ann","c","stream"), item("8","Ann","c","stream")]);
  assert.deepEqual(groups.map(g => g.map(c => c.id)), [["1","3"],["2"],["4"],["5"],["6"],["7"],["8"]]);
});

test("profile posts keep consecutive topics together and start a new group each day", () => {
  const topicItem = (id: string, topic: string, day = "2026-12-10") => ({
    ...item(id), first_said_at: `${day}T10:00:00Z`, entities: [{ id: topic, type: "asset", name: topic }],
  } as unknown as ClaimView);
  const groups = postGroups([topicItem("1", "cg:sol"), topicItem("2", "cg:sol"), topicItem("3", "cg:eth"),
    topicItem("4", "cg:sol"), topicItem("5", "cg:sol", "2026-12-09")]);
  assert.deepEqual(groups.map(g => g.items.map(c => c.id)), [["1", "2"], ["3"], ["4"], ["5"]]);
});

test("a recording that reports a person's view does not label them as the speaker", () => {
  const claim = item("1", "Ann", "a", "stream");
  assert.equal(recordingAttribution(claim, "a").speaker?.name, "Ann");
  claim.evidence[0].attribution = "reported";
  assert.deepEqual(recordingAttribution(claim, "a"), {label: "Reporting on Ann", speaker: null});
  assert.equal(recordingAttribution(claim, "b").label, "Speaker unconfirmed");
});
