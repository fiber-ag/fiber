import assert from "node:assert/strict";
import { test } from "node:test";
import { STATE_LABEL, waitingLine } from "./videos.ts";

const v = (over: Record<string, unknown>) => ({ state: "queued", origin: "link", progress: null, attempts: 0, ...over }) as Parameters<typeof waitingLine>[0];

test("what a video without a transcript is waiting for, in the reader's words", () => {
  assert.equal(waitingLine(v({})), "Waiting for a slot on the GPU box");
  assert.equal(waitingLine(v({ attempts: 1 })), "Waiting for a slot on the GPU box, try 2 of 3");
  assert.equal(waitingLine(v({ origin: "listed" })), "Waiting for YouTube's captions");
  assert.equal(waitingLine(v({ state: "running" })), "Starting on the GPU box");
  assert.equal(waitingLine(v({ state: "running", progress: { readS: 600, durationS: null } })), "Transcribed 10:00");
  assert.equal(waitingLine(v({ state: "running", progress: { readS: 600, durationS: 2400 } })), "Transcribed 10:00 of 40:00");
  // The transcript is in; the one pass that tells the speakers apart runs over the whole recording at the end.
  assert.equal(waitingLine(v({ state: "running", progress: { readS: 2398, durationS: 2400 } })), "Separating speakers");
  assert.equal(waitingLine(v({ state: "failed" })), "The GPU box could not transcribe it");
  assert.equal(waitingLine(v({ state: "failed", origin: "listed" })), "Its captions could not be fetched");
  assert.equal(waitingLine(v({ state: "no_captions", origin: "listed" })), "YouTube has no captions for it");
  assert.equal(waitingLine(v({ state: "cancelled" })), "Cancelled before it finished");
  assert.equal(waitingLine(v({ state: "done" })), "");
  assert.equal(STATE_LABEL.running, "Transcribing");
});
