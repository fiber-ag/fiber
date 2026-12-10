import assert from "node:assert/strict";
import { test } from "node:test";
import { boxOnline, resolveSpeaker, saidAt, speakerKey, type FeedSpeaker } from "./stream-feed.ts";

const sp = (label: string, o: Partial<FeedSpeaker> = {}): FeedSpeaker => ({ sessionId: "a", label, name: null, role: null, mergedInto: null, entityId: null, image: null, ...o });
const map = (...xs: FeedSpeaker[]) => new Map(xs.map((x) => [speakerKey(x.sessionId, x.label), x]));

test("a named speaker shows its name, initials and image", () => {
  const r = resolveSpeaker("a", "S1", map(sp("S1", { name: "Lisa Abramowicz", role: "Anchor", entityId: "p:lisa", image: "/x.png" })));
  assert.deepEqual(r, { name: "Lisa Abramowicz", avatar: "LA", image: "/x.png", entityId: "p:lisa", role: "Anchor" });
});

test("an unnamed or unknown label reads as Speaker N, with the label as avatar", () => {
  assert.deepEqual(resolveSpeaker("a", "S3", map(sp("S3"))), { name: "Speaker 3", avatar: "S3", image: null, entityId: null, role: null });
  assert.equal(resolveSpeaker("a", "S7", new Map()).name, "Speaker 7");
});

test("a null label is an unknown speaker", () => {
  assert.deepEqual(resolveSpeaker("a", null, new Map()), { name: "Unknown speaker", avatar: "?", image: null, entityId: null, role: null });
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
