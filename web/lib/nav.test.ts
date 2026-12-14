import assert from "node:assert/strict";
import { test } from "node:test";
import { SECTIONS, currentSection, isUnder, headerShellTheme } from "./nav.ts";

test("the registry supplies the board links and overflow destinations in order", () => {
  assert.deepEqual(SECTIONS.filter((s) => s.placement === "primary").map((s) => [s.label, s.href]), [
    ["Voices", "/"], ["Compare", "/compare"], ["People", "/people"], ["Topics", "/topics"], ["Saved", "/saved"],
  ]);
  assert.deepEqual(SECTIONS.filter((s) => s.placement === "overflow").map((s) => [s.label, s.href]), [
    ["Feed", "/following"], ["Talks", "/talks"], ["Predictions", "/predictions"],
  ]);
  assert.equal(new Set(SECTIONS.map((s) => s.id)).size, SECTIONS.length);
  assert.equal(new Set(SECTIONS.map((s) => s.href)).size, SECTIONS.length);
});

test("pages light their owning section, including legacy destinations", () => {
  const cases: [string, string | null][] = [
    ["/", "Voices"], ["/compare", "Compare"], ["/voices/p:ann", "People"],
    ["/topics", "Topics"], ["/topics/o:acme", "Topics"],
    ["/following", "Feed"], ["/claims", "Feed"], ["/claims/42", "Feed"],
    ["/stories", "Topics"], ["/stories/7", "Topics"],
    ["/companies", "Topics"], ["/companies/cg:eth", "Topics"],
    ["/people/p:ann", "People"], ["/predictions", "Predictions"],
    ["/talks/7", "Talks"], ["/saved", "Saved"],
    ["/peoplex", null], ["/monitor", null], ["/search", null],
  ];
  for (const [path, expected] of cases) assert.equal(currentSection(path)?.label ?? null, expected, path);
  assert.equal(isUnder("/comparex", "/compare"), false);
  assert.equal(isUnder("/topics", "/"), false);
});

test("only home, compare and one-segment voice profiles receive the board shell", () => {
  assert.equal(headerShellTheme("/"), "white");
  assert.equal(headerShellTheme("/compare"), "dark");
  assert.equal(headerShellTheme("/voices/p%3Aann"), "warm");
  for (const path of ["/voices", "/voices/", "/voices/p:ann/edit", "/voicesx/ann", "/compare/topic", "/comparex", "/people", "/topics", "/search", "/saved", "/following"]) {
    assert.equal(headerShellTheme(path), null, path);
  }
});
