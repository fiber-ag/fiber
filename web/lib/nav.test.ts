import assert from "node:assert/strict";
import { test } from "node:test";
import { SECTIONS, currentSection, headerShellTheme } from "./nav.ts";

test("the header and sidebar have exactly three reader destinations", () => {
  assert.deepEqual(SECTIONS.map(s => [s.label, s.href]), [
    ["Voices", "/"], ["Company", "/companies"], ["People", "/people"],
  ]);
  for (const path of ["/", "/companies", "/people"]) assert.equal(headerShellTheme(path), "white");
});

test("deeper views keep the owning section active", () => {
  for (const path of ["/", "/compare", "/claims/42", "/stories/7", "/topics/o:acme"])
    assert.equal(currentSection(path)?.label, "Voices", path);
  for (const path of ["/companies", "/companies/o:acme"]) assert.equal(currentSection(path)?.label, "Company", path);
  for (const path of ["/people", "/people/p:ann", "/voices/p:ann"]) assert.equal(currentSection(path)?.label, "People", path);
  for (const path of ["/peoplex", "/monitor", "/search", "/saved", "/following", "/talks", "/predictions"])
    assert.equal(currentSection(path), null, path);
  assert.equal(headerShellTheme("/compare"), "white");
  assert.equal(headerShellTheme("/voices/p%3Aann"), "warm");
  assert.equal(headerShellTheme("/voices/p:ann/edit"), null);
});
