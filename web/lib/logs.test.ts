import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { merged } from "./logs.ts";

test("merged interleaves every task's lines by time, strips colors, and keeps the newest", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fiber-logs-"));
  await writeFile(path.join(dir, "poll.log"), "2026-12-10T08:00:01.000Z fetched 3\n2026-12-10T08:00:03.000Z fetched 4\n");
  await writeFile(path.join(dir, "web.log"), "2026-12-10T08:00:02.000Z \x1b[32m✓ Ready\x1b[0m\n");
  await writeFile(path.join(dir, "extract.pid"), "123");
  await writeFile(path.join(dir, "extract.log"), "[5/7] v5 coingecko-news -> ok\n");
  assert.deepEqual(await merged(500, dir), [
    { task: "poll", at: "2026-12-10T08:00:01.000Z", text: "fetched 3" },
    { task: "web", at: "2026-12-10T08:00:02.000Z", text: "✓ Ready" },
    { task: "poll", at: "2026-12-10T08:00:03.000Z", text: "fetched 4" },
  ]);
  assert.deepEqual((await merged(1, dir)).map((l) => l.text), ["fetched 4"]);
});
