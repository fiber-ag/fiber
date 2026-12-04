import assert from "node:assert/strict";
import { test } from "node:test";
import { LABEL_KEYS, labelKey, parseLabelRequest } from "./labels.ts";

test("label keys write the rows fiber label writes", () => {
  assert.deepEqual(LABEL_KEYS, {
    y: { show: true, major: false, duplicate: false },
    n: { show: false, major: false, duplicate: false },
    m: { show: true, major: true, duplicate: false },
    d: { show: false, major: false, duplicate: true },
  });
});

test("a stored label reads back as the key that wrote it", () => {
  assert.deepEqual((["y", "n", "m", "d"] as const).map((k) => labelKey(LABEL_KEYS[k])), ["y", "n", "m", "d"]);
  assert.equal(labelKey(null), null);
});

test("label requests need a positive integer signal id and a known key", () => {
  assert.deepEqual(parseLabelRequest({ signalId: 42, key: "m" }), { signalId: 42, key: "m" });
  assert.deepEqual(parseLabelRequest({ signalId: "42", key: "m" }), { error: "signalId must be a positive integer" });
  assert.deepEqual(parseLabelRequest({ signalId: 0, key: "m" }), { error: "signalId must be a positive integer" });
  assert.deepEqual(parseLabelRequest({ signalId: 1.5, key: "y" }), { error: "signalId must be a positive integer" });
  assert.deepEqual(parseLabelRequest({ signalId: 42, key: "toString" }), { error: "key must be one of y, n, m, d" });
  assert.deepEqual(parseLabelRequest({ signalId: 42, key: "x" }), { error: "key must be one of y, n, m, d" });
  assert.deepEqual(parseLabelRequest(null), { error: "body must be a JSON object" });
});
