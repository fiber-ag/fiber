import assert from "node:assert/strict";
import { test } from "node:test";
import { EMPTY_PREFS, parsePrefs, serializePrefs, togglePref } from "./prefs.ts";

const cookie = (v: unknown) => encodeURIComponent(JSON.stringify(v));

test("old preference cookies preserve saves and discard retired lists", () => {
  const old = parsePrefs(cookie({ people: ["p:ann"], topics: ["cg:sol"], stories: ["42"], saved: ["12", "c:34"] }));
  assert.deepEqual(old, { saved: ["12", "c:34"] });
  assert.equal(decodeURIComponent(serializePrefs(old)), '{"saved":["12","c:34"]}');
});

test("saved IDs are validated, deduplicated and bounded", () => {
  const p = parsePrefs(cookie({ saved: ["42", "42", "<b>", 7, "9"] }));
  assert.deepEqual(p, { saved: ["42", "9"] });
  assert.deepEqual(parsePrefs(serializePrefs(p)), p);
  for (const raw of [undefined, "", "%7Bnot json", cookie(null), cookie({ saved: "42" })]) {
    assert.deepEqual(parsePrefs(raw), EMPTY_PREFS);
  }
  assert.equal(parsePrefs(cookie({ saved: Array.from({ length: 151 }, (_, i) => String(i)) })).saved.length, 150);
});

test("saving prepends a claim, unsaving removes it, and a full list still allows removal", () => {
  const saved = togglePref({ saved: ["12"] }, "34");
  assert.deepEqual(saved, { saved: ["34", "12"] });
  assert.deepEqual(togglePref(saved, "12"), { saved: ["34"] });
  const full = { saved: Array.from({ length: 150 }, (_, i) => String(i)) };
  assert.equal(togglePref(full, "new"), full);
  assert.equal(togglePref(full, "0").saved.length, 149);
  const large = { saved: Array.from({ length: 40 }, (_, i) => `${i}${"a".repeat(100)}`) };
  assert.equal(togglePref(large, "new"), large);
});
