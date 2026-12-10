import { afterAll, expect, test } from "vitest";

import { closePool } from "../src/db";
import * as outbox from "../src/repositories/outbox";
import * as sessions from "../src/repositories/sessions";
import { inRollback } from "./db";

afterAll(closePool);

let word = 0;
const t = (t0: number, t1: number, text: string) => ({ t0, t1, speaker_id: "S1", text, end: { segmentId: 1, word: word++ } });
const make = (tx: Parameters<typeof sessions.create>[0], sourceId: string | null = null) =>
  sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {}, sourceId });

test("append numbers turns gapless across calls and cursor reports the last one", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    expect(await outbox.cursor(tx, s.id)).toEqual({ seq: 0, t1: 0, segmentId: 0, word: -1 });
    expect(await outbox.append(tx, s.id, [t(0, 5, "a"), t(5, 9, "b")])).toBe(2);
    expect(await outbox.append(tx, s.id, [t(9, 12, "c")])).toBe(1);
    expect(await outbox.append(tx, s.id, [])).toBe(0);
    expect(await outbox.cursor(tx, s.id)).toEqual({ seq: 3, t1: 12, segmentId: 1, word: word - 1 });
    expect((await outbox.unsent(tx, s.id, 10)).map((x) => [x.seq, x.text])).toEqual([[1, "a"], [2, "b"], [3, "c"]]);
  });
});

test("unsent respects sent_seq and the limit, and markSent never moves backwards", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, [t(0, 1, "a"), t(1, 2, "b"), t(2, 3, "c")]);
    await outbox.markSent(tx, s.id, 2);
    await outbox.markSent(tx, s.id, 1);
    expect((await outbox.unsent(tx, s.id, 10)).map((x) => x.seq)).toEqual([3]);
    await outbox.append(tx, s.id, [t(3, 4, "d"), t(4, 5, "e")]);
    expect((await outbox.unsent(tx, s.id, 2)).map((x) => x.seq)).toEqual([3, 4]);
  });
});

test("pending lists sources with unsent turns or no final push, and setAside removes one", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx, "src-a");
    const mine = async () => (await outbox.pending(tx)).filter((p) => p.session_id === s.id);
    await outbox.append(tx, s.id, [t(0, 1, "a")]);
    expect(await mine()).toEqual([{ session_id: s.id, depth: 1, settled: false, aside: false }]);
    await outbox.markSent(tx, s.id, 1);
    expect(await mine()).toEqual([{ session_id: s.id, depth: 0, settled: false, aside: false }]);
    await outbox.markFinal(tx, s.id);
    expect(await mine()).toEqual([]);
    await outbox.setAside(tx, s.id, "rejected");
    expect(await mine()).toEqual([]);
  });
});

test("a session with a source and no turns is pending with depth 0", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx, "src-b");
    expect((await outbox.pending(tx)).filter((p) => p.session_id === s.id)).toEqual([{ session_id: s.id, depth: 0, settled: false, aside: false }]);
    await outbox.setAside(tx, s.id, "rejected");
    expect((await outbox.pending(tx)).filter((p) => p.session_id === s.id)).toEqual([]);
  });
});

test("pending reports settled, and lists a set-aside session again only after retryAsideAfterS", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx, "src-c");
    const mine = async (opts?: { retryAsideAfterS?: number }) => (await outbox.pending(tx, opts)).filter((p) => p.session_id === s.id);
    await outbox.markSettled(tx, s.id);
    expect((await mine())[0]).toMatchObject({ settled: true, aside: false });
    await outbox.setAside(tx, s.id, "rejected");
    expect(await mine()).toEqual([]);
    expect(await mine({ retryAsideAfterS: 600 })).toEqual([]);
    await tx.query("update push_state set set_aside_at = now() - interval '601 seconds' where session_id = $1", [s.id]);
    expect(await mine()).toEqual([]);
    expect(await mine({ retryAsideAfterS: 600 })).toEqual([{ session_id: s.id, depth: 0, settled: true, aside: true }]);
    await outbox.clearAside(tx, s.id);
    expect((await mine())[0]).toMatchObject({ aside: false });
    const row = (await tx.query("select set_aside_at, set_aside_reason from push_state where session_id = $1", [s.id])).rows[0];
    expect(row).toEqual({ set_aside_at: null, set_aside_reason: null });
  });
});

test("a session without a source is never pending", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, [t(0, 1, "a")]);
    expect((await outbox.pending(tx)).filter((p) => p.session_id === s.id)).toEqual([]);
  });
});

test("depths lists sessions with unsent turns, and listAside the set-aside ones with reason and time", async () => {
  await inRollback(async (tx) => {
    const a = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {}, sourceId: "a" });
    const b = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {}, sourceId: "b" });
    await outbox.append(tx, a.id, [1, 2, 3].map((i) => ({ t0: i, t1: i + 1, speaker_id: "S1", text: "t" + i, end: { segmentId: 1, word: i } })));
    await outbox.markSent(tx, a.id, 1);
    await outbox.setAside(tx, b.id, "bad source");
    const depths = await outbox.depths(tx);
    expect(depths.find((d) => d.session_id === a.id)).toEqual({ session_id: a.id, depth: 2 });
    expect(depths.some((d) => d.session_id === b.id)).toBe(false);
    const aside = (await outbox.listAside(tx)).find((x) => x.session_id === b.id)!;
    expect(aside.reason).toBe("bad source");
    expect(Date.parse(aside.at)).not.toBeNaN();
    await outbox.clearAside(tx, b.id);
    expect((await outbox.listAside(tx)).some((x) => x.session_id === b.id)).toBe(false);
  });
});

test("unsettledEnded lists ended, unsettled, unfinalised sessions with a source that ended long enough ago", async () => {
  await inRollback(async (tx) => {
    const mk = async (sourceId: string | null, status: "stopped" | "degraded" | "live") => {
      const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {}, sourceId });
      await tx.query("update sessions set status = $2, stopped_at = now() - interval '120 seconds' where id = $1", [s.id, status]);
      return s.id;
    };
    const stopped = await mk("a", "stopped");
    const degraded = await mk("a", "degraded");
    const noSource = await mk(null, "stopped");
    const live = await mk("a", "live");
    const settled = await mk("a", "stopped");
    await outbox.markSettled(tx, settled);
    const finalPushed = await mk("a", "stopped");
    await outbox.markFinal(tx, finalPushed);
    const recent = await mk("a", "stopped");
    await tx.query("update sessions set stopped_at = now() - interval '10 seconds' where id = $1", [recent]);
    const ids = await outbox.unsettledEnded(tx, { endedBeforeS: 60 });
    expect(ids).toContain(stopped);
    expect(ids).toContain(degraded);
    for (const id of [noSource, live, settled, finalPushed, recent]) expect(ids).not.toContain(id);
  });
});
