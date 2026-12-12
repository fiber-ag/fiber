import assert from "node:assert/strict";
import { test } from "node:test";
import { parseClaimQuery } from "./claims.ts";
import { followingHref, followingView } from "./following.ts";

const view = (qs: string, people: string[] = ["p:ann", "p:bob"]) => followingView(new URLSearchParams(qs), people);

test("Following opens on Everyone; only scope=following reads the followed people", () => {
  const all = view("kind=talk&sort=reported&source=macro");
  assert.equal(all.scope, "everyone");
  const q = parseClaimQuery(all.query);
  assert.deepEqual([q.speakers, q.kind, q.sort, q.source], [[], "talk", "reported", "macro"], "the next page carries every filter");
  assert.equal(view("").scope, "everyone", "a reader who follows people still lands on Everyone");

  const mine = view("scope=following&kind=prediction&sort=reported");
  assert.equal(mine.scope, "following");
  assert.deepEqual(parseClaimQuery(mine.query).speakers, ["p:ann", "p:bob"], "later pages keep to the followed people");
});

test("an old scope=everyone link still reads Everyone, a source forces Everyone, and Following with nobody followed stays Following", () => {
  assert.equal(view("scope=everyone", []).scope, "everyone");
  assert.equal(view("scope=following", []).scope, "following", "the page shows its people-to-follow discovery");
  assert.equal(view("scope=following&source=live").scope, "everyone");
  const legacy = view("source=news");
  assert.deepEqual([legacy.scope, legacy.source], ["everyone", "crypto"]);
  assert.equal(view("scope=bogus&kind=metric").kind, null, "unknown values fall back to the defaults");
  assert.equal(view("scope=bogus").scope, "everyone");
});

test("links keep Following through kind, sort and the scope switch; Everyone is the bare page and alone keeps a source", () => {
  const mine = view("scope=following&kind=opinion");
  assert.equal(followingHref(mine, { sort: "reported" }), "/following?scope=following&kind=opinion&sort=reported");
  assert.equal(followingHref(mine, { kind: null }), "/following?scope=following");
  assert.equal(followingHref(mine, { scope: "everyone" }), "/following?kind=opinion");

  const all = view("kind=opinion&sort=reported&source=live");
  assert.equal(followingHref(all, { scope: "following" }), "/following?scope=following&kind=opinion&sort=reported", "Following drops the source");
  assert.equal(followingHref(all, { source: null }), "/following?kind=opinion&sort=reported");
  assert.equal(followingHref(all, { kind: null, sort: null }), "/following?source=live");
  assert.equal(followingHref(view("scope=everyone"), {}), "/following", "the old explicit Everyone canonicalises to the bare page");
  assert.equal(followingHref(view(""), {}), "/following");
});
