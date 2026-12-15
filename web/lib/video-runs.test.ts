import assert from "node:assert/strict";
import { test } from "node:test";
import { youtubeVideoId as boxSide } from "../../src/videos/links.ts";
import { sessionValue, videoAdd, videoCancel, videoRemove } from "./admin.ts";
import { runState, youtubeVideoId } from "./video-runs.ts";

const row = (status: string, over: { attempts?: number; running?: boolean } = {}) => ({ status, attempts: over.attempts ?? 0, running: over.running ?? false });

test("a link's state: queued until the box runs it, running while it does, failed after three tries", () => {
  assert.equal(runState(row("pending")), "queued");
  assert.equal(runState(row("pending", { running: true })), "running");
  assert.equal(runState(row("error", { attempts: 1 })), "queued");
  assert.equal(runState(row("error", { attempts: 2, running: true })), "running");
  assert.equal(runState(row("error", { attempts: 3 })), "failed");
  assert.equal(runState(row("fetched")), "done");
  assert.equal(runState(row("cancelled")), "cancelled");
  // A cancelled run the box has not stopped yet is still cancelled.
  assert.equal(runState(row("cancelled", { running: true })), "cancelled");
  assert.equal(runState(row("blocked")), "failed");
});

// web/ cannot import src/ at build time, so the link rule is written twice. This is what keeps the copies the same.
test("the page and the CLI read a YouTube link the same way", () => {
  const cases: [string, string | null][] = [
    ["https://www.youtube.com/watch?v=QB5BNdBFujE", "QB5BNdBFujE"],
    ["https://youtube.com/watch?v=QB5BNdBFujE&t=120s", "QB5BNdBFujE"],
    ["  https://m.youtube.com/watch?v=QB5BNdBFujE  ", "QB5BNdBFujE"],
    ["https://youtu.be/QB5BNdBFujE?si=abc", "QB5BNdBFujE"],
    ["https://www.youtube.com/live/QB5BNdBFujE", "QB5BNdBFujE"],
    ["https://www.youtube.com/shorts/QB5BNdBFujE", "QB5BNdBFujE"],
    ["https://www.youtube.com/embed/QB5BNdBFujE", "QB5BNdBFujE"],
    ["http://www.youtube.com/watch?v=QB5BNdBFujE", "QB5BNdBFujE"],
    ["https://www.youtube.com/@Bloomberg", null],
    ["https://www.youtube.com/playlist?list=PLabc", null],
    ["https://www.youtube.com/watch?v=short", null],
    ["https://www.youtube.com/watch", null],
    ["https://vimeo.com/123456789", null],
    ["https://evil.test/watch?v=QB5BNdBFujE", null],
    ["javascript:alert(1)", null],
    ["QB5BNdBFujE", null],
    ["", null],
  ];
  for (const [url, id] of cases) {
    assert.equal(youtubeVideoId(url), id, url);
    assert.equal(boxSide(url), id, `src: ${url}`);
  }
});

const TOKEN = "s3cret-token";
const admin = { cookie: `fiber_admin=${sessionValue(TOKEN)}` };
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://fiber.test${path}`, { method: "POST", headers: { host: "fiber.test", "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const out = async (r: Response) => [r.status, await r.json()];
const URL_OK = "https://youtu.be/QB5BNdBFujE";

test("adding a video run needs the admin cookie and a link to one YouTube video", async () => {
  const added: [string, boolean][] = [];
  const add = async (url: string, images: boolean) => {
    added.push([url, images]);
    return { videoId: "QB5BNdBFujE", result: "queued" as const };
  };
  assert.deepEqual(await out(await videoAdd(post("/api/videos", { url: URL_OK }), add, TOKEN)), [401, { error: "log in as admin" }]);
  assert.deepEqual(await out(await videoAdd(post("/api/videos", { url: URL_OK }, admin), add, undefined)), [403, { error: "admin is disabled" }]);
  assert.deepEqual(await out(await videoAdd(post("/api/videos", { url: URL_OK }, { ...admin, origin: "https://evil.test" }), add, TOKEN)), [403, { error: "cross-origin request" }]);
  assert.deepEqual(await out(await videoAdd(post("/api/videos", { url: URL_OK }, { ...admin, "content-type": "text/plain" }), add, TOKEN)), [415, { error: "send application/json" }]);
  assert.deepEqual(await out(await videoAdd(post("/api/videos", { url: "https://www.youtube.com/@Bloomberg" }, admin), add, TOKEN)), [400, { error: "not a YouTube video URL" }]);
  assert.deepEqual(await out(await videoAdd(post("/api/videos", { link: URL_OK }, admin), add, TOKEN)), [400, { error: "not a YouTube video URL" }]);
  assert.deepEqual(await out(await videoAdd(post("/api/videos", { url: URL_OK, images: "yes" }, admin), add, TOKEN)), [400, { error: "images must be a boolean" }]);
  assert.deepEqual(added, []);
  assert.deepEqual(await out(await videoAdd(post("/api/videos", { url: URL_OK }, admin), add, TOKEN)), [200, { video_id: "QB5BNdBFujE", result: "queued" }]);
  assert.deepEqual(await out(await videoAdd(post("/api/videos", { url: URL_OK, images: true }, admin), add, TOKEN)), [200, { video_id: "QB5BNdBFujE", result: "queued" }]);
  // The picture is read only when asked.
  assert.deepEqual(added, [[URL_OK, false], [URL_OK, true]]);
});

test("cancelling a video run needs the admin cookie and a run that is still waiting", async () => {
  const cancel = async (id: string) => id === "QB5BNdBFujE";
  assert.deepEqual(await out(await videoCancel(post("/api/videos/QB5BNdBFujE/cancel", {}), "QB5BNdBFujE", cancel, TOKEN)), [401, { error: "log in as admin" }]);
  assert.deepEqual(await out(await videoCancel(post("/api/videos/QB5BNdBFujE/cancel", {}, admin), "QB5BNdBFujE", cancel, TOKEN)), [200, { video_id: "QB5BNdBFujE", cancelled: true }]);
  assert.deepEqual(await out(await videoCancel(post("/api/videos/aaaaaaaaaaa/cancel", {}, admin), "aaaaaaaaaaa", cancel, TOKEN)), [404, { error: "no waiting video run aaaaaaaaaaa" }]);
});

test("removing a video run needs the admin cookie and a cancelled or failed run without a transcript", async () => {
  const removed: string[] = [];
  const remove = async (id: string) => (id === "QB5BNdBFujE" ? (removed.push(id), true) : false);
  assert.deepEqual(await out(await videoRemove(post("/api/videos/QB5BNdBFujE/remove", {}), "QB5BNdBFujE", remove, TOKEN)), [401, { error: "log in as admin" }]);
  assert.deepEqual(removed, []);
  assert.deepEqual(await out(await videoRemove(post("/api/videos/QB5BNdBFujE/remove", {}, admin), "QB5BNdBFujE", remove, TOKEN)), [200, { video_id: "QB5BNdBFujE", removed: true }]);
  assert.deepEqual(await out(await videoRemove(post("/api/videos/aaaaaaaaaaa/remove", {}, admin), "aaaaaaaaaaa", remove, TOKEN)), [404, { error: "no cancelled or failed video run aaaaaaaaaaa without a transcript" }]);
});
