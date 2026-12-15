import assert from "node:assert/strict";
import { test } from "node:test";
import { SECTIONS, currentSection } from "./nav.ts";

test("the header has the four reader destinations", () => {
  assert.deepEqual(SECTIONS.map(s => [s.label, s.href]), [
    ["Home", "/"], ["Stories", "/topics"], ["People", "/people"], ["Companies", "/solana"],
  ]);
});

test("deeper views keep the owning section active", () => {
  for (const path of ["/", "/compare", "/claims/42"])
    assert.equal(currentSection(path)?.label, "Home", path);
  for (const path of ["/topics", "/stories/7"]) assert.equal(currentSection(path)?.label, "Stories", path);
  for (const path of ["/people", "/people/p:ann", "/voices/p:ann"]) assert.equal(currentSection(path)?.label, "People", path);
  for (const path of ["/topics/o:acme", "/solana", "/companies", "/companies/o:acme"]) assert.equal(currentSection(path)?.label, "Companies", path);
  for (const path of ["/peoplex", "/monitor", "/search", "/saved", "/following", "/talks", "/predictions"])
    assert.equal(currentSection(path), null, path);
});
