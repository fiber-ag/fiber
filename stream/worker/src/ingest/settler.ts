import { SettleConfig } from "../contracts";
import type { Queryable } from "../db";
import { childLogger } from "../lib/logger";
import { buildTurns, settledTurns, wordItems } from "../pipeline/turns";
import { hearTurns } from "./promos";
import type { Hub } from "../realtime/hub";
import * as outbox from "../repositories/outbox";
import * as promos from "../repositories/promos";
import * as segments from "../repositories/segments";
import * as sessions from "../repositories/sessions";
import * as speakers from "../repositories/speakers";
import { createLoop, type Loop, type LoopFactory } from "./loop";

const log = childLogger({ module: "settler" });

const MAX_MERGE_HOPS = 10;

export interface SettlerDeps {
  db: Queryable;
  hub?: Hub;
  sessionId: string;
  config: SettleConfig;
}

/**
 * One per session: every interval of stream time, the turns that have settled are appended to the outbox. A turn
 * already there never changes; later merges only affect turns not yet written. The final run writes the rest.
 */
export function createSettler(deps: SettlerDeps): Loop {
  const { db, hub, sessionId, config } = deps;

  async function run(upTo: number): Promise<void> {
    try {
      if (upTo === Number.POSITIVE_INFINITY) await settleFinal(db, sessionId, config, hub);
      else await settleOnce(db, sessionId, config, upTo, hub);
    } catch (error) {
      log.error({ sessionId, err: error instanceof Error ? error.message : String(error) }, "settle run failed");
    }
  }

  // The final run writes the held-back tail, so a stopped session loses nothing.
  return createLoop(run, { intervalS: config.settle_interval_s, finalRun: true });
}

/**
 * The final run: settle everything left, then mark the session settled, so the pusher may finish it. Throws on
 * failure and marks nothing then. The loop uses it, and so does the pusher's sweep for a session whose loop never ran it.
 */
export async function settleFinal(db: Queryable, sessionId: string, cfg: SettleConfig = SettleConfig.parse({}), hub?: Hub): Promise<void> {
  await settleOnce(db, sessionId, cfg, Number.POSITIVE_INFINITY, hub);
  await promos.prune(db, new Date());
}

async function settleOnce(db: Queryable, sessionId: string, config: SettleConfig, upTo: number, hub?: Hub): Promise<void> {
  const final = upTo === Number.POSITIVE_INFINITY;
  const session = await sessions.get(db, sessionId);
  // A video run has no speakers until its one whole-file pass, so nothing of it settles while it is read. Its final run
  // writes every turn at once when that pass landed, and nothing when it did not: an unlabelled half is not a transcript.
  const video = session?.kind === "video";
  if (video && (!final || !session.complete)) {
    if (final) await outbox.markSettled(db, sessionId);
    return;
  }
  const cursor = await outbox.cursor(db, sessionId);
  // The cursor is a word position, so a word is emitted once however the labels around it change between runs.
  const fresh = await segments.fromId(db, sessionId, cursor.segmentId);
  const items = wordItems(fresh).filter((i) => i.segmentId > cursor.segmentId || (i.segmentId === cursor.segmentId && i.word > cursor.word));
  const mergedInto = new Map((await speakers.list(db, sessionId)).map((s) => [s.speaker_id, s.merged_into]));
  const resolve = (id: string | null): string | null => {
    let current = id;
    for (let hop = 0; current !== null && hop < MAX_MERGE_HOPS; hop++) {
      const next = mergedInto.get(current) ?? null;
      if (next === null) break;
      current = next;
    }
    return current;
  };
  const settled = settledTurns(buildTurns(items, resolve), { clock: upTo, settleS: config.settle_s, final });
  await outbox.append(db, sessionId, settled);
  try {
    // A recording is heard once, top to bottom: nothing in it is a repeat, and its words must not teach the box that
    // a live channel's lines are promos.
    if (session && !video) await hearTurns({ db, hub, sessionId, source: sessions.sourceKey(session) }, settled);
  } catch (error) {
    // Telling promos from speech must never hold the transcript back.
    log.error({ sessionId, err: error instanceof Error ? error.message : String(error) }, "promo check failed");
  }
  // Only the final run, and only after its append succeeded: the pusher may then finish the session.
  if (final) await outbox.markSettled(db, sessionId);
}

/** Every session settles. Throws on a bad config. */
export function settlerFactory(): LoopFactory {
  return ({ db, hub, sessionId, config }) => createSettler({ db, hub, sessionId, config: SettleConfig.parse(config) });
}
