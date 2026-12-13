import assert from "node:assert/strict";
import { test } from "node:test";
import { STATE_LABEL, waitingLine } from "./videos.ts";

const v = (over: Record<string, unknown>) => ({ state: "queued", progress: null, attempts: 0, ...over }) as Parameters<typeof waitingLine>[0];

test("what a video without a transcript is waiting for, in the reader's words", () => {
  assert.equal(waitingLine(v({})), "Waiting for a slot on the GPU box");
  assert.equal(waitingLine(v({ attempts: 1 })), "Waiting for a slot on the GPU box, try 2 of 3");
  assert.equal(waitingLine(v({ state: "running" })), "Starting on the GPU box");
  assert.equal(waitingLine(v({ state: "running", progress: { readS: 600, durationS: null } })), "Transcribed 10:00");
  assert.equal(waitingLine(v({ state: "running", progress: { readS: 600, durationS: 2400 } })), "Transcribed 10:00 of 40:00");
  // The transcript is in; the one pass that tells the speakers apart runs over the whole recording at the end.
  assert.equal(waitingLine(v({ state: "running", progress: { readS: 2398, durationS: 2400 } })), "Separating speakers");
  assert.equal(waitingLine(v({ state: "failed" })), "The GPU box could not transcribe it");
  assert.equal(waitingLine(v({ state: "cancelled" })), "Cancelled before it finished");
  assert.equal(waitingLine(v({ state: "done" })), "");
  // A video comes in one way, a link run on the GPU box: there is no state for YouTube captions.
  assert.deepEqual(Object.keys(STATE_LABEL).sort(), ["cancelled", "done", "failed", "queued", "running"]);
  assert.equal(STATE_LABEL.running, "Transcribing");
});
