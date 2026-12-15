import assert from "node:assert/strict";
import { test } from "node:test";
import { workerStatus } from "./worker-status.ts";

const now = Date.parse("2026-12-15T12:00:00Z");
const old = now - 600_000;
const empty = { passStartedAt: null, lastSignalAt: null, working: [], failed: false };

test("a quiet queue needs both waiting work and evidence of prior activity", () => {
  assert.equal(workerStatus(empty, 10, null, now), "No recent signal");
  assert.equal(workerStatus(empty, 0, old, now), "No recent signal");
  assert.equal(workerStatus(empty, 10, old, now), "Check queue");
  assert.equal(workerStatus(empty, 10, now, now), "Recent output");
});

test("an overdue subject stays visible while its peers finish", () => {
  const pass = { ...empty, passStartedAt: old, lastSignalAt: old };
  assert.equal(workerStatus(pass, 0, null, now - 1), "Running");
  assert.equal(workerStatus(pass, 0, null, now), "Possibly stuck");
  assert.equal(workerStatus(pass, 0, now, now), "Running");
  const job = { kind: "episode", id: "1", title: "News", source: "rss", since: new Date(old).toISOString() };
  assert.equal(workerStatus({ ...pass, working: [job] }, 1, now, now), "Possibly stuck");
});

test("a finished pass does not keep showing as running", () => {
  assert.equal(workerStatus({ ...empty, lastSignalAt: now }, 0, null, now), "Between passes");
  assert.equal(workerStatus({ ...empty, lastSignalAt: now, failed: true }, 2, null, now), "Pass errors");
});
