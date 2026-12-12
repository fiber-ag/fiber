import assert from "node:assert/strict";
import { test } from "node:test";
import { parseClaimQuery } from "./claims.ts";
import { followingHref, followingView } from "./following.ts";

const view = (qs: string, people: string[] = ["p:ann", "p:bob"]) => followingView(new URLSearchParams(qs), people);

test("Following reads the followed people; Everyone reads every claim with its source filter", () => {
  const mine = view("kind=prediction&sort=reported");
  assert.equal(mine.scope, "following");
  assert.deepEqual(parseClaimQuery(mine.query).speakers, ["p:ann", "p:bob"]);

  const all = view("scope=everyone&kind=talk&sort=reported&source=macro");
  assert.equal(all.scope, "everyone");
  const q = parseClaimQuery(all.query);
  assert.deepEqual([q.speakers, q.kind, q.sort, q.source], [[], "talk", "reported", "macro"], "the next page carries every filter");
});

test("Everyone works with nobody followed, and an old source link means Everyone", () => {
  assert.equal(view("scope=everyone", []).scope, "everyone");
  assert.equal(view("", []).scope, "following");
  const legacy = view("source=news");
  assert.deepEqual([legacy.scope, legacy.source], ["everyone", "crypto"]);
  assert.equal(view("scope=bogus&kind=metric").kind, null, "unknown values fall back to the defaults");
});

test("links keep kind and sort across the scope switch; only Everyone keeps a source", () => {
  const all = view("scope=everyone&kind=opinion&sort=reported&source=live");
  assert.equal(followingHref(all, { scope: "following" }), "/following?kind=opinion&sort=reported");
  assert.equal(followingHref(view("kind=opinion"), { scope: "everyone" }), "/following?scope=everyone&kind=opinion");
  assert.equal(followingHref(all, { source: null }), "/following?scope=everyone&kind=opinion&sort=reported");
  assert.equal(followingHref(all, { kind: null, sort: null }), "/following?scope=everyone&source=live");
  assert.equal(followingHref(view(""), {}), "/following");
});
