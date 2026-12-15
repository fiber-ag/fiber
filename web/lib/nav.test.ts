import assert from "node:assert/strict";
import { test } from "node:test";
import { SECTIONS, currentSection } from "./nav.ts";

test("the header has the five reader destinations", () => {
  assert.deepEqual(SECTIONS.map(s => [s.label, s.href]), [
    ["Voices", "/"], ["Topics", "/topics"], ["People", "/people"], ["Markets", "/solana"], ["Lookback", "/memory"],
  ]);
});

test("deeper views keep the owning section active", () => {
  for (const path of ["/", "/compare", "/claims/42"])
    assert.equal(currentSection(path)?.label, "Voices", path);
  for (const path of ["/topics", "/stories/7", "/topics/o:acme"]) assert.equal(currentSection(path)?.label, "Topics", path);
  for (const path of ["/people", "/people/p:ann", "/voices/p:ann"]) assert.equal(currentSection(path)?.label, "People", path);
  for (const path of ["/solana", "/companies", "/companies/o:acme"]) assert.equal(currentSection(path)?.label, "Markets", path);
  assert.equal(currentSection("/memory")?.label, "Lookback");
  for (const path of ["/peoplex", "/monitor", "/search", "/saved", "/following", "/talks", "/predictions"])
    assert.equal(currentSection(path), null, path);
});
