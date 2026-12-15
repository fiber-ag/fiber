import assert from "node:assert/strict";
import { test } from "node:test";
import { parseClaimQuery } from "./claims.ts";
import { followingHref, followingView } from "./following.ts";

const view = (qs: string) => followingView(new URLSearchParams(qs));

test("the legacy feed retains all-claims filters without a following scope", () => {
  const all = view("scope=following&kind=talk&sort=reported&source=macro&format=stream&outlet=example.com");
  const q = parseClaimQuery(all.query);
  assert.deepEqual([q.speakers, q.kind, q.sort, q.source, q.format, q.outlet], [[], "talk", "reported", "macro", "stream", "example.com"]);
  assert.equal(view("scope=everyone").query.toString(), "");
  assert.equal(view("source=news").source, "crypto");
  assert.equal(view("kind=metric&format=bogus&sort=bogus").query.toString(), "");
});

test("filter links preserve valid filters and omit retired scopes and cleared values", () => {
  const all = view("scope=following&kind=opinion&sort=reported&source=live&format=article&outlet=example.com");
  assert.equal(followingHref(all, { source: null }), "/following?kind=opinion&sort=reported&format=article&outlet=example.com");
  assert.equal(followingHref(all, { kind: null, sort: null }), "/following?source=live&format=article&outlet=example.com");
  assert.equal(followingHref(view("scope=following"), {}), "/following");
});
