import assert from "node:assert/strict";
import { test } from "node:test";
import { SECTIONS, currentSection, usesReaderHeader } from "./nav.ts";

test("the header and sidebar have exactly three reader destinations", () => {
  assert.deepEqual(SECTIONS.map(s => [s.label, s.href]), [
    ["Voices", "/"], ["Topics", "/topics"], ["People", "/people"],
  ]);
  for (const path of ["/", "/topics", "/people"]) assert.equal(usesReaderHeader(path), true);
});

test("deeper views keep the owning section active", () => {
  for (const path of ["/", "/compare", "/claims/42"])
    assert.equal(currentSection(path)?.label, "Voices", path);
  for (const path of ["/topics", "/stories/7", "/topics/o:acme"]) assert.equal(currentSection(path)?.label, "Topics", path);
  for (const path of ["/people", "/people/p:ann", "/voices/p:ann", "/companies", "/companies/o:acme"]) assert.equal(currentSection(path)?.label, "People", path);
  for (const path of ["/peoplex", "/monitor", "/search", "/saved", "/following", "/talks", "/predictions"])
    assert.equal(currentSection(path), null, path);
  assert.equal(usesReaderHeader("/stories/7"), true);
  assert.equal(usesReaderHeader("/stories"), false);
  assert.equal(usesReaderHeader("/compare"), true);
  assert.equal(usesReaderHeader("/people/p%3Aann"), true);
  assert.equal(usesReaderHeader("/voices/p%3Aann"), true);
  assert.equal(usesReaderHeader("/voices/p:ann/edit"), false);
});
