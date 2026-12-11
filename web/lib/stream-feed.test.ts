import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedSources, boxOnline, nameFlags, proofLine, resolveSpeaker, saidAt, sessionQuality, speakerKey, type FeedSpeaker } from "./stream-feed.ts";

const sp = (label: string, o: Partial<FeedSpeaker> = {}): FeedSpeaker => ({ sessionId: "a", label, name: null, role: null, mergedInto: null, promo: false, entityId: null, image: null, method: null, confidence: null, evidence: null, caption: null, ...o });
const map = (...xs: FeedSpeaker[]) => new Map(xs.map((x) => [speakerKey(x.sessionId, x.label), x]));

test("a named speaker shows its name, initials and image", () => {
  const lisa = sp("S1", { name: "Lisa Abramowicz", role: "Anchor", entityId: "p:lisa", image: "/x.png" });
  assert.deepEqual(resolveSpeaker("a", "S1", map(lisa)), { name: "Lisa Abramowicz", avatar: "LA", image: "/x.png", entityId: "p:lisa", role: "Anchor", proof: lisa, promo: false });
});

test("an unnamed or unknown label reads as Speaker N, with the label as avatar", () => {
  assert.deepEqual(resolveSpeaker("a", "S3", map(sp("S3"))), { name: "Speaker 3", avatar: "S3", image: null, entityId: null, role: null, proof: null, promo: false });
  assert.equal(resolveSpeaker("a", "S7", new Map()).name, "Speaker 7");
});

test("a null label is an unknown speaker", () => {
  assert.deepEqual(resolveSpeaker("a", null, new Map()), { name: "Unknown speaker", avatar: "?", image: null, entityId: null, role: null, proof: null, promo: false });
});

test("a merged speaker shows the speaker it was merged into, through a chain", () => {
  const m = map(sp("S5", { mergedInto: "S3" }), sp("S3", { mergedInto: "S1" }), sp("S1", { name: "Jay Powell" }));
  assert.equal(resolveSpeaker("a", "S5", m).name, "Jay Powell");
  assert.equal(resolveSpeaker("a", "S3", m).name, "Jay Powell");
});

test("a merge into an unnamed speaker shows the surviving label", () => {
  assert.equal(resolveSpeaker("a", "S4", map(sp("S4", { mergedInto: "S2" }))).name, "Speaker 2");
});

test("a merge cycle ends instead of looping", () => {
  const r = resolveSpeaker("a", "S1", map(sp("S1", { mergedInto: "S2" }), sp("S2", { mergedInto: "S1" })));
  assert.match(r.name, /^Speaker [12]$/);
});

test("speakers of another session do not leak", () => {
  const m = map(sp("S1", { sessionId: "b", name: "Other" }));
  assert.equal(resolveSpeaker("a", "S1", m).name, "Speaker 1");
});

test("said-at is session start plus offset, or arrival when the start is unknown", () => {
  const created = new Date("2026-12-11T10:00:00Z");
  assert.equal(saidAt(new Date("2026-12-11T09:00:00Z"), 90.5, created), "2026-12-11T09:01:30.500Z");
  assert.equal(saidAt(null, 90.5, created), "2026-12-11T10:00:00.000Z");
});

test("the box is online while its last heartbeat is at most 90 s old", () => {
  const now = Date.parse("2026-12-11T10:00:00Z");
  assert.equal(boxOnline("2026-12-11T09:58:30Z", now), true);
  assert.equal(boxOnline("2026-12-11T09:58:29Z", now), false);
  assert.equal(boxOnline(null, now), false);
});

test("a name is flagged for each thing it lacks: a surname, a role, a person", () => {
  assert.deepEqual(nameFlags(sp("S1", { name: "Anna" })), ["First name only", "No role or company", "Not linked to a person"]);
  assert.deepEqual(nameFlags(sp("S1", { name: "Dana Reyes", role: "Asset Manager, JP Morgan" })), ["Not linked to a person"]);
  assert.deepEqual(nameFlags(sp("S1", { name: "Dana Reyes", role: "Asset Manager, JP Morgan", entityId: "p:dana-reyes" })), []);
  assert.deepEqual(nameFlags(sp("S1")), [], "an unnamed voice has no name to flag");
});

test("the proof line says how a name was given, with that method's number", () => {
  assert.equal(proofLine({ method: "caption", confidence: 0.85 }), "Named from an on-screen caption; this voice spoke 85% of the time it was up.");
  assert.equal(proofLine({ method: "transcript", confidence: 0.75 }), "Named from what was said, 75% confident.");
  assert.equal(proofLine({ method: "voiceprint", confidence: 0.81 }), "Recognised by voice from an earlier broadcast, 81% similar.");
  assert.equal(proofLine({ method: "human", confidence: 1 }), "Set by a person.");
});

test("session quality counts turns by named and linked speaker, and voices by how they were named", () => {
  const speakers = map(
    sp("S1", { name: "Dana Reyes", role: "Asset Manager, JP Morgan", entityId: "p:dana-reyes", method: "caption" }),
    sp("S2", { name: "Anna", method: "transcript" }),
    sp("S3"),
    sp("S4", { mergedInto: "S1" }),
  );
  const counts = [{ label: "S1", turns: 5 }, { label: "S4", turns: 1 }, { label: "S2", turns: 2 }, { label: "S3", turns: 1 }, { label: null, turns: 1 }];
  assert.deepEqual(sessionQuality({ sessionId: "a", sourceId: "bb", live: true }, counts, speakers), {
    sessionId: "a", sourceId: "bb", live: true, turns: 10, promo: 0, named: 8, linked: 6,
    caption: 1, transcript: 1, voice: 0, human: 0, unnamed: 1, review: 1,
  });
});

test("a heartbeat's blocked sources are read, and anything malformed is left out", () => {
  const since = "2026-12-11T10:53:00.000Z";
  assert.deepEqual(blockedSources({ blocked: [{ source_id: "bloomberg-live", since, next_attempt_at: since }, { source_id: 3, since }, { source_id: "x", since: "soon" }] }), [{ sourceId: "bloomberg-live", since }]);
  assert.deepEqual(blockedSources({}), []);
  assert.deepEqual(blockedSources(null), []);
});

test("a promo voice is nobody: it shows as a promo, and its turns are left out of the session's naming", () => {
  const speakers = map(sp("S1", { name: "Lisa Abramowicz", role: "Anchor", entityId: "p:lisa", method: "caption" }), sp("S2", { promo: true }), sp("S3", { mergedInto: "S2" }));
  assert.deepEqual(resolveSpeaker("a", "S3", speakers), { name: "Promo", avatar: "AD", image: null, entityId: null, role: null, proof: null, promo: true });
  const q = sessionQuality({ sessionId: "a", sourceId: "bb", live: true }, [{ label: "S1", turns: 6 }, { label: "S2", turns: 3 }, { label: "S3", turns: 1 }], speakers);
  assert.deepEqual([q.turns, q.promo, q.named, q.unnamed], [6, 4, 6, 0]);
});
