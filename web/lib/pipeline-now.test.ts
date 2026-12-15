import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, utimes } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

registerHooks({ resolve: (spec, ctx, next) => spec === "server-only" ? { url: "data:text/javascript,", shortCircuit: true } : next(spec, ctx) });
const dir = await mkdtemp(path.join(tmpdir(), "fiber-workers-"));
await mkdir(path.join(dir, "logs"));
await mkdir(path.join(dir, "web"));
const cwd = process.cwd();
process.chdir(path.join(dir, "web"));
const { pipelineNow } = await import("./pipeline-now.ts");
process.chdir(cwd);
const workers = ["gate", "articles", "videos", "resolve", "stories"] as const;
const empty = { passStartedAt: null, lastSignalAt: null, working: [], failed: false };
const stamp = (second: number) => `2020-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
const ms = (second: number) => Date.parse(stamp(second));
const log = async (worker: string, lines: string[]) => writeFile(path.join(dir, "logs", `${worker}.log`), lines.join("\n") + "\n");
const line = (second: number, text: string) => `${stamp(second)} ${text}`;
beforeEach(async () => {
  for (const worker of workers) await rm(path.join(dir, "logs", `${worker}.log`), { force: true });
});
after(() => rm(dir, { recursive: true, force: true }));

test("missing files and noise produce empty independent snapshots", async () => {
  await log("gate", ["not timestamped", line(1, "> fiber@ fiber /repo"), line(2, ""), line(3, "unrelated debug output"), "2020-99-01T00:00:00Z gate: bad"]);
  assert.deepEqual(await pipelineNow(), Object.fromEntries(workers.map(worker => [worker, empty])));
});

test("each worker tracks its own pass and completion", async () => {
  for (const worker of workers) await log(worker, [line(1, `worker ${worker} started`)]);
  let all = await pipelineNow();
  for (const worker of workers) assert.deepEqual(all[worker], { ...empty, passStartedAt: ms(1), lastSignalAt: ms(1) });
  await log("gate", [line(1, "worker gate started"), line(2, "\x1b[1mgate\x1b[0m: 4 episodes, cost_usd 0.01")]);
  await log("resolve", [line(1, "worker resolve started"), line(3, "resolve: 1 pairs, 0 merged, 0 errors, cost_usd 0"), line(4, "embed: 2 claims")]);
  all = await pipelineNow();
  assert.deepEqual(all.gate, { ...empty, lastSignalAt: ms(2) });
  assert.deepEqual(all.resolve, { ...empty, lastSignalAt: ms(4) });
  assert.equal(all.articles.passStartedAt, ms(1));
  assert.equal(all.videos.passStartedAt, ms(1));
  assert.equal(all.stories.passStartedAt, ms(1));
});

test("old unmatched subjects survive log age and unrelated lines", async () => {
  await log("articles", [line(1, "pipeline working episode e1 source Old subject"), line(2, "pipeline working episode e2 source Other subject"), line(3, "pipeline source Other subject -> 1 filed"), line(4, "unrelated last line")]);
  await utimes(path.join(dir, "logs", "articles.log"), new Date(0), new Date(0));
  assert.deepEqual((await pipelineNow()).articles, {
    passStartedAt: ms(1), lastSignalAt: ms(3), failed: false,
    working: [{ kind: "episode", id: "e1", source: "source", title: "Old subject", since: stamp(1) }],
  });
});

test("working subjects are isolated by worker and matched by source and full title", async () => {
  const working = "pipeline working window v:1 same window v:1";
  await log("articles", [line(1, working), line(2, "pipeline working episode e2 other window v:1"), line(3, "pipeline same window v:1 -> 0 filed")]);
  await log("videos", [line(1, working)]);
  const all = await pipelineNow();
  assert.deepEqual(all.articles.working.map(w => w.id), ["e2"]);
  assert.deepEqual(all.videos.working.map(w => w.id), ["v:1"]);
});

test("pass summaries clear unmatched work, and errors remain visible until the next pass", async () => {
  await log("articles", [line(1, "worker articles started"), line(2, "pipeline working episode a s title"), line(3, "pipeline s title -> ERROR account blocked"), line(4, "pipeline working episode b s remaining"), line(5, "articles: 2 episodes, 2 calls, 0 filed, 0 dropped, 1 errors, cost_usd 0")]);
  assert.deepEqual((await pipelineNow()).articles, { ...empty, lastSignalAt: ms(5), failed: true });
  await log("articles", [line(5, "articles: 2 episodes, 1 errors, cost_usd 0"), line(6, "worker articles started")]);
  assert.deepEqual((await pipelineNow()).articles, { ...empty, passStartedAt: ms(6), lastSignalAt: ms(6) });
});

test("new pass markers and legacy CLI restarts discard abandoned subjects and errors", async () => {
  for (const worker of ["articles", "videos"] as const) {
    await log(worker, [line(1, "pipeline working episode old s title"), line(2, "pipeline s title -> ERROR failed"), line(3, "pipeline working episode abandoned s title"), line(4, worker === "articles" ? "worker articles started" : "> node --env-file=.env src/cli.ts argue videos --concurrency 4")]);
  }
  const all = await pipelineNow();
  for (const worker of ["articles", "videos"] as const) assert.deepEqual(all[worker], { ...empty, passStartedAt: ms(4), lastSignalAt: ms(4) });
});

test("stories run through merge and briefs, while held is a complete pass", async () => {
  await log("stories", [line(1, "worker stories started"), line(2, "stories: 3 calls, 2 filed, 1 new, 0 none, 1 errors, 0 retired, cost_usd 0.1"), line(3, "story-merge: skipped, ran within 24h")]);
  assert.deepEqual((await pipelineNow()).stories, { ...empty, passStartedAt: ms(1), lastSignalAt: ms(3), failed: true });
  await log("stories", [line(1, "worker stories started"), line(2, "stories: 0 calls, 0 filed, 0 errors, cost_usd 0"), line(3, "story-merge: 0 pairs, 0 calls, 0 merged, cost_usd 0"), line(4, "briefs: 0 calls, 0 written, 0 rejected, cost_usd 0"), line(5, "unrelated output")]);
  assert.deepEqual((await pipelineNow()).stories, { ...empty, lastSignalAt: ms(4) });
  await log("stories", [line(5, "stories: held, 12 episodes still wait for the arguments prompt")]);
  assert.deepEqual((await pipelineNow()).stories, { ...empty, lastSignalAt: ms(5), held: 12 });
});

test("worker errors differ from completion summaries and reset on restart", async () => {
  for (const worker of workers) await log(worker, [line(1, `worker ${worker} started`), line(2, `${worker}: database unavailable`)]);
  const all = await pipelineNow();
  for (const worker of workers) assert.deepEqual(all[worker], { ...empty, lastSignalAt: ms(2), failed: true });
  await log("gate", [line(1, "gate: database unavailable"), line(2, "> node --env-file=.env src/cli.ts gate --concurrency 6")]);
  assert.deepEqual((await pipelineNow()).gate, { ...empty, passStartedAt: ms(2), lastSignalAt: ms(2) });
});

test("legacy completion-only logs and process failures have meaningful timestamps without raw lines", async () => {
  await log("videos", [line(1, "videos: 0 episodes, 0 calls, 0 filed, 0 dropped, 0 errors, cost_usd 0")]);
  await log("resolve", [line(1, "worker resolve started"), line(2, "TypeError: database failure"), line(3, "    at function (/repo/private.ts:10:1)"), line(4, " ELIFECYCLE  Command failed.")]);
  const all = await pipelineNow();
  assert.deepEqual(all.videos, { ...empty, lastSignalAt: ms(1) });
  assert.deepEqual(all.resolve, { ...empty, lastSignalAt: ms(4), failed: true });
  assert.ok(!JSON.stringify(all).includes("private.ts"));
});

test("same timestamp events preserve file order and a tail cut drops a partial line", async () => {
  await log("articles", ["x".repeat(70 * 1024), line(1, "worker articles started"), line(1, "pipeline working episode a s title"), line(1, "articles: 1 episodes, 1 calls, 1 filed, 0 errors, cost_usd 0"), line(1, "worker articles started"), line(1, "pipeline working episode b s current")]);
  assert.deepEqual((await pipelineNow()).articles.working.map(w => w.id), ["b"]);
});

test("legacy passes recover from previous failures without explicit start markers", async () => {
  await log("articles", [line(1, "articles: 1 episodes, 1 errors, cost_usd 0"), line(2, "pipeline working episode recovered s title")]);
  assert.deepEqual((await pipelineNow()).articles, {
    ...empty, passStartedAt: ms(2), lastSignalAt: ms(2),
    working: [{ kind: "episode", id: "recovered", source: "s", title: "title", since: stamp(2) }],
  });
  await log("videos", [line(1, "videos: 1 episodes, 1 errors, cost_usd 0"), line(2, "videos: 0 episodes, 0 errors, cost_usd 0")]);
  assert.deepEqual((await pipelineNow()).videos, { ...empty, lastSignalAt: ms(2) });
});

test("a result error at the start of the tail survives its pass summary", async () => {
  await log("articles", [line(1, "pipeline s title -> ERROR unavailable"), line(2, "articles: 1 episodes, 0 errors, cost_usd 0")]);
  assert.deepEqual((await pipelineNow()).articles, { ...empty, lastSignalAt: ms(2), failed: true });
});

test("auxiliary errors remain signals without ending concurrent work", async () => {
  await log("videos", [line(1, "worker videos started"), line(2, "pipeline working window v:1 s window v:1"), line(3, "reextract window v:2 -> ERROR unavailable"), line(4, "pipeline topics: unavailable")]);
  const state = (await pipelineNow()).videos;
  assert.equal(state.passStartedAt, ms(1));
  assert.equal(state.lastSignalAt, ms(4));
  assert.equal(state.failed, true);
  assert.deepEqual(state.working.map(w => w.id), ["v:1"]);
});

test("the exact subject closes even when two truncated headlines match", async () => {
  await log("articles", [line(1, "pipeline working episode a rss Same"), line(2, "pipeline working episode b rss Same"), line(3, "pipeline result episode b rss Same -> 1 filed")]);
  assert.deepEqual((await pipelineNow()).articles.working.map(w => w.id), ["a"]);
});

test("an old video sync command is not the video arguments worker", async () => {
  await log("videos", [line(1, "> node --env-file=.env src/cli.ts videos sync"), line(2, "ELIFECYCLE Command failed.")]);
  assert.deepEqual((await pipelineNow()).videos, empty);
});

test("individual decisions update progress without resetting a long pass", async () => {
  await log("stories", [line(1, "worker stories started"), line(6, "story claim 402 -> story 12")]);
  await log("resolve", [line(2, "worker resolve started"), line(8, "resolve 11:22 -> kept apart")]);
  const snapshot = await pipelineNow();
  assert.deepEqual(snapshot.stories, { ...empty, passStartedAt: ms(1), lastSignalAt: ms(6) });
  assert.deepEqual(snapshot.resolve, { ...empty, passStartedAt: ms(2), lastSignalAt: ms(8) });
});

test("gate topics and promote failures mark gate failed", async () => {
  await log("gate", [line(1, "worker gate started"), line(2, "pipeline topics: boom")]);
  assert.deepEqual((await pipelineNow()).gate, { ...empty, passStartedAt: ms(1), lastSignalAt: ms(2), failed: true });
  await log("gate", [line(1, "worker gate started"), line(2, "pipeline promote: boom"), line(3, "gate: 0 episodes, cost_usd 0")]);
  assert.deepEqual((await pipelineNow()).gate, { ...empty, lastSignalAt: ms(3), failed: true });
});
