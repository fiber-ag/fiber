import assert from "node:assert/strict";
import { test } from "node:test";
import { embedUrl, parsePlayerInfo, seekTo, PLAYER_FRAME_ID, PLAYER_ORIGIN } from "./youtube-player.ts";

test("the player's reports are read, and anything else is ignored", () => {
  assert.deepEqual(parsePlayerInfo(JSON.stringify({ event: "infoDelivery", info: { currentTime: 12.5, playerState: 1 } })), { currentTime: 12.5, playerState: 1 });
  assert.deepEqual(parsePlayerInfo(JSON.stringify({ event: "initialDelivery", info: { currentTime: "x" } })), {});
  assert.deepEqual(parsePlayerInfo(JSON.stringify({ event: "infoDelivery", info: null })), {});
  for (const other of [JSON.stringify({ event: "onReady" }), "not json", 5, null, { event: "infoDelivery" }]) assert.equal(parsePlayerInfo(other), null);
});

test("a seek tells the frame to jump and play, on the embed's own origin", () => {
  const sent: [string, string][] = [];
  const doc = { getElementById: (id: string) => (id === PLAYER_FRAME_ID ? { contentWindow: { postMessage: (m: string, o: string) => sent.push([m, o]) } } : null) } as unknown as Document;
  seekTo(75, doc);
  assert.deepEqual(sent.map(([m, o]) => [JSON.parse(m).func, JSON.parse(m).args, o]), [["seekTo", [75, true], PLAYER_ORIGIN], ["playVideo", [], PLAYER_ORIGIN]]);
  seekTo(1, { getElementById: () => null } as unknown as Document);
  assert.ok(embedUrl("AAAAAAAAAAA").startsWith(PLAYER_ORIGIN + "/embed/AAAAAAAAAAA?enablejsapi=1"));
});
