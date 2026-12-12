import assert from "node:assert/strict";
import { test } from "node:test";
import { SECTIONS, currentSection } from "./nav.ts";

test("the sidebar lists the reader sections in order, with no More group", () => {
  assert.deepEqual(SECTIONS.map((s) => s.label), ["Topics", "Following", "People", "Talks", "Predictions", "Saved"]);
});

test("older pages light the section that now holds them", () => {
  const at = (path: string) => currentSection(path)?.label ?? null;
  assert.equal(at("/"), "Topics");
  assert.equal(at("/topics"), "Topics");
  assert.equal(at("/following"), "Following");
  assert.equal(at("/claims"), "Following");
  assert.equal(at("/claims/42"), "Following");
  assert.equal(at("/stories"), "Topics");
  assert.equal(at("/stories/7"), "Topics");
  assert.equal(at("/companies"), "Topics");
  assert.equal(at("/companies/cg:eth"), "Topics");
  assert.equal(at("/topics/o:acme"), "Topics");
  assert.equal(at("/people/p:ann"), "People");
  assert.equal(at("/predictions"), "Predictions");
  assert.equal(at("/peoplex"), null, "a prefix must end at a path segment");
  assert.equal(at("/monitor"), null);
  assert.equal(at("/search"), null);
});
