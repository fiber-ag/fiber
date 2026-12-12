import { expect, test } from "vitest";

import { fiberClient, type IngestBatch } from "../src/push/fiber-client";

const batch: IngestBatch = { box_id: "b", sessions: [], speakers: [], voices: [], captions: [], turns: [] };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

test("ingest posts JSON with the bearer token and returns the turn count", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return reply(200, { ok: true, turns: 3 });
  }) as unknown as typeof fetch;
  const client = fiberClient({ url: "https://fiber.test/", token: "tok", fetch: f });
  expect(await client.ingest(batch)).toEqual({ ok: true, turns: 3 });
  expect(seen[0]!.url).toBe("https://fiber.test/api/box/ingest");
  expect(seen[0]!.init.method).toBe("POST");
  const headers = seen[0]!.init.headers as Record<string, string>;
  expect(headers.authorization).toBe("Bearer tok");
  expect(headers["content-type"]).toBe("application/json");
  expect(JSON.parse(seen[0]!.init.body as string)).toEqual(batch);
});

test("a 413 and a thrown fetch are results, not exceptions", async () => {
  const tooBig = fiberClient({ url: "https://f.test", token: "t", fetch: (async () => reply(413, { error: "too many turns: 501" })) as unknown as typeof fetch });
  expect(await tooBig.ingest(batch)).toEqual({ ok: false, status: 413, error: "too many turns: 501" });
  const down = fiberClient({ url: "https://f.test", token: "t", fetch: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch });
  expect(await down.ingest(batch)).toEqual({ ok: false, status: 0, error: "ECONNREFUSED" });
});

test("a non-JSON error body is kept as text", async () => {
  const client = fiberClient({ url: "https://f.test", token: "t", fetch: (async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch });
  expect(await client.ingest(batch)).toEqual({ ok: false, status: 502, error: "bad gateway" });
});

test("a request that outlives the timeout comes back as status 0", async () => {
  const hang = ((_url: string, init: RequestInit) =>
    new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
  const client = fiberClient({ url: "https://f.test", token: "t", fetch: hang, timeoutMs: 20 });
  const res = await client.ingest(batch);
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.status).toBe(0);
});

test("plan parses the body and throws on a non-2xx", async () => {
  const plan = { slots: 2, sources: [{ id: "s", url: "https://youtu.be/x", priority: 1, enabled: true }] };
  const seen: RequestInit[] = [];
  const ok = fiberClient({ url: "https://f.test", token: "tok", fetch: (async (_u: string, init: RequestInit) => { seen.push(init); return reply(200, plan); }) as unknown as typeof fetch });
  expect(await ok.plan()).toEqual(plan);
  expect((seen[0]!.headers as Record<string, string>).authorization).toBe("Bearer tok");
  const bad = fiberClient({ url: "https://f.test", token: "t", fetch: (async () => reply(401, { error: "unauthorized" })) as unknown as typeof fetch });
  await expect(bad.plan()).rejects.toThrow(/401.*unauthorized/);
});

test("voices parses the known voices and throws on a non-2xx", async () => {
  const voices = [{ name: "Lisa Abramowicz", role: null, embedding: [1, 0], n: 9 }];
  const seen: string[] = [];
  const ok = fiberClient({ url: "https://f.test/", token: "tok", fetch: (async (u: string) => { seen.push(u); return reply(200, { voices }); }) as unknown as typeof fetch });
  expect(await ok.voices()).toEqual(voices);
  expect(seen).toEqual(["https://f.test/api/box/voices"]);
  const bad = fiberClient({ url: "https://f.test", token: "t", fetch: (async () => reply(503, { error: "down" })) as unknown as typeof fetch });
  await expect(bad.voices()).rejects.toThrow(/503.*down/);
});
