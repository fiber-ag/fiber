import assert from "node:assert/strict";
import { test } from "node:test";
import { EMPTY_PREFS, parsePrefs, serializePrefs, togglePref } from "./prefs.ts";

const cookie = (v: unknown) => encodeURIComponent(JSON.stringify(v));

test("a cookie from before story follows keeps its people, topics and saves, and follows no story", () => {
  const old = parsePrefs(cookie({ people: ["p:ann"], topics: ["cg:sol", "o:acme"], saved: ["12"] }));
  assert.deepEqual(old, { people: ["p:ann"], topics: ["cg:sol", "o:acme"], stories: [], saved: ["12"] });
});

test("followed stories are their own list of story numbers, apart from tracked topics", () => {
  const p = parsePrefs(cookie({ topics: ["cg:sol"], stories: ["42", "42", "cg:sol", "<b>", 7, "9"] }));
  assert.deepEqual(p.stories, ["42", "9"], "numbers only, each once");
  assert.deepEqual(p.topics, ["cg:sol"]);
  assert.deepEqual(parsePrefs(serializePrefs(p)), p, "what is written reads back the same");
  assert.deepEqual(parsePrefs("%7Bnot json"), EMPTY_PREFS);
  assert.deepEqual(parsePrefs(cookie({ stories: "42" })).stories, [], "a list that is not a list reads as empty");
});

test("following a story leaves tracked topics alone, and unfollowing takes its merged ids too", () => {
  const tracked = togglePref(EMPTY_PREFS, "topics", "cg:sol");
  const both = togglePref(tracked, "stories", "6");
  assert.deepEqual([both.topics, both.stories], [["cg:sol"], ["6"]]);
  assert.deepEqual(togglePref(both, "topics", "cg:sol").stories, ["6"], "untracking the topic keeps the story");

  const merged = { ...EMPTY_PREFS, stories: ["5", "8"] };
  assert.deepEqual(togglePref(merged, "stories", "6", ["5"]).stories, ["8"], "story 5 merged into 6: it counts as following 6");
  assert.deepEqual(togglePref(EMPTY_PREFS, "stories", "6", ["5"]).stories, ["6"]);
});
