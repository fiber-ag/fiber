import { expect, test, vi } from "vitest";

import { createShutdown } from "../src/lib/shutdown";

function parts(log: string[], over: Partial<Record<string, () => Promise<void> | void>> = {}) {
  const step = (name: string) => over[name] ?? (async () => void log.push(name));
  return {
    stopScheduler: step("scheduler"), stopPusher: step("pusher"), closeServer: step("server"), closePool: step("pool"),
    exit: (code: number) => void log.push("exit " + code),
    log: () => undefined,
  };
}

test("scheduler and pusher stop and settle before the server closes, and the pool closes last", async () => {
  const log: string[] = [];
  let finishPusher!: () => void;
  const pusherDone = new Promise<void>((r) => (finishPusher = r));
  const shutdown = createShutdown(parts(log, { pusher: async () => { await pusherDone; log.push("pusher"); } }));
  const done = shutdown();
  await Promise.resolve();
  await Promise.resolve();
  expect(log).toEqual(["scheduler"]);
  finishPusher();
  await done;
  expect(log).toEqual(["scheduler", "pusher", "server", "pool", "exit 0"]);
});

test("a failing step is logged and the later steps still run", async () => {
  const log: string[] = [];
  const shutdown = createShutdown(parts(log, { server: async () => { throw new Error("close failed"); } }));
  await shutdown();
  expect(log).toEqual(["scheduler", "pusher", "pool", "exit 0"]);
});

test("a second call does not run the sequence twice", async () => {
  const log: string[] = [];
  const shutdown = createShutdown(parts(log));
  await Promise.all([shutdown(), shutdown()]);
  expect(log.filter((l) => l === "pool")).toHaveLength(1);
  expect(log.filter((l) => l.startsWith("exit"))).toHaveLength(1);
});

test("a step that never finishes is cut off by the deadline and the process exits anyway", async () => {
  vi.useFakeTimers();
  try {
    const log: string[] = [];
    const shutdown = createShutdown({ ...parts(log, { server: () => new Promise<void>(() => undefined) }), deadlineMs: 20_000 });
    void shutdown();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(log).not.toContain("exit 1");
    await vi.advanceTimersByTimeAsync(2);
    expect(log).toContain("exit 1");
    expect(log).not.toContain("pool");
  } finally {
    vi.useRealTimers();
  }
});
