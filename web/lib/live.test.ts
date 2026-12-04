import assert from "node:assert/strict";
import { test } from "node:test";
import { liveState, minutesAgo } from "./live.ts";

const now = Date.parse("2026-12-04T12:00:00Z");

test("a live session is Live only while its newest segment is at most 3 minutes old", () => {
  assert.equal(liveState("live", "2026-12-04T11:59:30Z", now), "live");
  assert.equal(liveState("live", "2026-12-04T11:57:00Z", now), "live");
  assert.equal(liveState("live", "2026-12-04T11:56:59Z", now), "reconnecting");
  assert.equal(liveState("live", null, now), "reconnecting");
});

test("stopped and errored sessions are Ended whatever their segments; starting stays Starting", () => {
  assert.equal(liveState("stopped", "2026-12-04T11:59:59Z", now), "ended");
  assert.equal(liveState("error", null, now), "ended");
  assert.equal(liveState("starting", null, now), "starting");
});

test("minutesAgo counts whole minutes, then hours", () => {
  assert.equal(minutesAgo("2026-12-04T11:59:30Z", now), "under a minute ago");
  assert.equal(minutesAgo("2026-12-04T11:53:00Z", now), "7 min ago");
  assert.equal(minutesAgo("2026-12-04T08:00:00Z", now), "4 h ago");
});
