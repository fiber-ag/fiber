import { type Reading, readCaption } from "../agents/caption";
import type { LlmClient } from "../agents/llm-client";
import { loadPrompt } from "../agents/prompts/registry";
import { CaptionConfig, type CaptionFrameEvent } from "../contracts";
import type { Queryable } from "../db";
import { childLogger } from "../lib/logger";
import { captionKey, captionVerdict, type ClosedSpan, closeAt, createCaptionMemo, framesDuring, judgeSpan, nameKey, type OpenSpan, pushReading, speechSeconds } from "../pipeline/captions";
import { resolveId } from "../pipeline/naming";
import type { Hub } from "../realtime/hub";
import * as captions from "../repositories/captions";
import * as diarization from "../repositories/diarization";
import * as speakers from "../repositories/speakers";

const log = childLogger({ module: "captioner" });

const LOST_RACE = "speaker merged or named more strongly during the check";
// Vision calls take about 6 s each; a promo reel can send a crop every few seconds. Reads run this many at once, and
// their results are folded into spans in the order the frames came.
const READS_AT_ONCE = 4;

interface StoredFrame {
  id: number;
  t: number;
  ocrText: string;
}

export interface Captioner {
  /** A crop whose text changed: stored, read, and folded into the caption spans. Returns at once; the work is queued. */
  onFrame(event: CaptionFrameEvent): void;
  /** A diarization window arrived, so spans that ended before it are settled and can be judged. */
  onWindow(): void;
  /**
   * The session is over: close the open span and judge every span left with the labels in force now. A user's stop
   * (`cancel`) skips the crops still queued, so no vision call is paid for after it.
   */
  finish(opts?: { cancel?: boolean }): Promise<void>;
}

export type CaptionerFactory = (input: { db: Queryable; hub: Hub; sessionId: string; config: Record<string, unknown>; kind?: "live" | "video" }) => Captioner | null;

export interface CaptionerDeps {
  db: Queryable;
  hub: Hub;
  sessionId: string;
  llm: LlmClient;
  config: CaptionConfig;
  /**
   * A video run: its speakers exist only after the whole-file pass, and most are named from the title, the description
   * or the transcript. So crops are only stored while the recording is read, and `finish`, which the runner calls after
   * the run's naming, reads the ones on screen while a speaker still without a name talks. A run with nobody left
   * unnamed makes no vision call.
   */
  deferred?: boolean;
}

/**
 * One per live session. Captions are read and judged one at a time, in the order the frames came, on a queue of its
 * own: a vision call that takes seconds never holds up transcript events.
 */
export function createCaptioner(deps: CaptionerDeps): Captioner {
  const { db, hub, sessionId, llm, config } = deps;
  const prompt = { ...loadPrompt("caption", config.caption_prompt), model: config.caption_model };
  let queue: Promise<void> = Promise.resolve();
  let open: OpenSpan | null = null;
  // Closed spans waiting for diarization to settle their range, oldest first.
  let pending: ClosedSpan[] = [];
  let cancelled = false;
  const memo = createCaptionMemo(config.caption_reuse_after);
  // A video run's crops, stored and not yet read.
  const held: StoredFrame[] = [];
  let reading = 0;
  const waiting: (() => void)[] = [];

  async function slot<T>(work: () => Promise<T>): Promise<T> {
    if (reading >= READS_AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
    reading++;
    try {
      return await work();
    } finally {
      reading--;
      waiting.shift()?.();
    }
  }

  /**
   * What a stored crop holds: from its text alone where that settles it, else from one vision call. Null when it was
   * not read (model calls are paused) or read nothing (a failed call). `keepWhole` runs for a person's caption.
   */
  async function readStored(frame: StoredFrame, jpegB64: string, keepWhole: () => Promise<void>): Promise<Reading | null> {
    const at = { t: frame.t, frameId: frame.id };
    const key = captionKey(frame.ocrText);
    if (frame.ocrText.trim() !== "") {
      // Some text, but too few letters to hold a name: a ticker, a clock, a logo.
      if (key.length < config.caption_min_letters) {
        await captions.insertReading(db, sessionId, { frameId: frame.id, callId: null, kind: "other", name: null, title: null, text: frame.ocrText });
        return { ...at, kind: "other", name: null, title: null, text: frame.ocrText };
      }
      const known = memo.get(key);
      if (known) {
        await captions.insertReading(db, sessionId, { frameId: frame.id, ...known });
        if (known.kind === "person") await keepWhole();
        return { ...at, kind: known.kind, name: known.name, title: known.title, text: known.text };
      }
      // No login, or the usage limit: the crop goes unread, as after a failed call, without a failed row for each.
      if (llm.paused?.()) return null;
    }
    const { call, reading: result } = await readCaption({ db, llm, sessionId, prompt }, { id: frame.id, t: frame.t, ocrText: frame.ocrText, jpegB64 });
    if (call) hub.publish(sessionId, { type: "call", data: call });
    // A failed call read nothing: the crop is not used, so it cannot cut a span short.
    if (call?.error) return null;
    if (call) memo.put(key, result, call.id);
    // Only a crop that shows a person's name can name a speaker, so only its whole picture is worth keeping.
    if (result.kind === "person") await keepWhole();
    return result;
  }

  /** Stores and reads one crop; null when it was skipped (a stop) or not read. */
  async function read(event: CaptionFrameEvent): Promise<Reading | null> {
    if (cancelled) return null;
    const frame = await captions.insertFrame(db, sessionId, { t: event.t, ocrText: event.ocr_text, image: Buffer.from(event.jpeg_b64, "base64") });
    return readStored({ id: frame.id, t: frame.t, ocrText: event.ocr_text }, event.jpeg_b64, async () => {
      if (event.frame_b64) await captions.setWhole(db, frame.id, Buffer.from(event.frame_b64, "base64"));
    });
  }

  /** A video run's crop: stored, with its whole picture when it could hold a name, and read at the end if at all. */
  async function hold(event: CaptionFrameEvent): Promise<void> {
    if (cancelled) return;
    const frame = await captions.insertFrame(db, sessionId, { t: event.t, ocrText: event.ocr_text, image: Buffer.from(event.jpeg_b64, "base64") });
    if (event.frame_b64 && captionKey(event.ocr_text).length >= config.caption_min_letters) await captions.setWhole(db, frame.id, Buffer.from(event.frame_b64, "base64"));
    held.push({ id: frame.id, t: frame.t, ocrText: event.ocr_text });
  }

  const fold = (result: Reading): void => {
    const step = pushReading(open, result, config.caption_max_hold_s);
    open = step.open;
    if (step.closed) pending.push(step.closed);
  };

  /** The held crops on screen while a speaker still without a name talks, read and folded into spans in time order. */
  async function readHeld(): Promise<void> {
    const frames = [...held].sort((a, b) => a.t - b.t);
    const last = frames.at(-1);
    if (!last) return;
    const roster = await speakers.list(db, sessionId);
    const rows = new Map(roster.map((s) => [s.speaker_id, s]));
    const turns = (await diarization.turnsInForce(db, sessionId, 0, last.t + config.caption_max_hold_s)).map((t) => ({ ...t, speaker_id: resolveId(roster, t.speaker_id) }));
    // Only a speaker a caption could still name: no name yet, not a promo voice, and enough speech for a span to be judged.
    const talk = speechSeconds(turns, 0, Number.POSITIVE_INFINITY);
    const wanted = turns.filter((t) => {
      const row = rows.get(t.speaker_id);
      return !row?.name && !row?.promo && (talk[t.speaker_id] ?? 0) >= config.caption_min_speech_s;
    });
    const chosen = framesDuring(frames, wanted, config.caption_max_hold_s);
    log.info({ sessionId, held: frames.length, read: chosen.length }, "reading the captions shown over unnamed speakers");
    const results = await Promise.all(
      chosen.map((frame) =>
        slot(async () => {
          if (cancelled) return null;
          const image = await captions.frameImage(db, sessionId, frame.id);
          // The whole picture is already stored; the ones not needed are dropped below.
          return image ? readStored(frame, image.toString("base64"), async () => undefined) : null;
        }).catch((error: unknown) => {
          log.error({ sessionId, t: frame.t, err: error instanceof Error ? error.message : String(error) }, "caption read failed");
          return null;
        }),
      ),
    );
    for (const result of results) if (result !== null) fold(result);
  }

  const enqueue = (work: () => Promise<void>): Promise<void> => {
    queue = queue.then(work).catch((error: unknown) => log.error({ sessionId, err: error instanceof Error ? error.message : String(error) }, "caption step failed"));
    return queue;
  };

  async function judge(span: ClosedSpan): Promise<void> {
    const roster = await speakers.list(db, sessionId);
    const turns = (await diarization.turnsInForce(db, sessionId, span.t0, span.t1)).map((t) => ({ ...t, speaker_id: resolveId(roster, t.speaker_id) }));
    const verdict = judgeSpan(speechSeconds(turns, span.t0, span.t1), config);
    const base = { name: span.name, title: span.title, text: span.text, t0: span.t0, t1: span.t1, firstFrameId: span.firstFrameId, shares: verdict.shares, speakerId: verdict.speakerId };
    if (verdict.speakerId === null) {
      await captions.insertSpan(db, sessionId, { ...base, status: "rejected", reason: verdict.reason });
      return;
    }
    const share = verdict.shares[verdict.speakerId] ?? 0;
    const current = roster.find((s) => s.speaker_id === verdict.speakerId);
    const kept = captionVerdict(current, share, span.name);
    if (kept !== null) {
      await captions.insertSpan(db, sessionId, { ...base, status: "rejected", reason: kept });
      return;
    }
    const named = await speakers.setCaptionName(db, sessionId, verdict.speakerId, { name: span.name, role: span.title, share, text: span.text, frameId: span.firstFrameId });
    // The same caption name seen again at no higher share changes nothing, and is still an accepted span.
    const same = named === null && current?.name_source === "caption" && current.name !== null && nameKey(current.name) === nameKey(span.name);
    await captions.insertSpan(db, sessionId, { ...base, status: named || same ? "accepted" : "rejected", reason: named || same ? null : LOST_RACE });
    // The first caption may have shown the name alone; a later one with the title line completes it.
    const titled = same && span.title ? await speakers.fillRole(db, sessionId, verdict.speakerId, span.title) : null;
    const changed = named ?? titled;
    if (changed) hub.publish(sessionId, { type: "speaker", data: changed });
  }

  async function judgeSettled(all = false): Promise<void> {
    if (pending.length === 0) return;
    const latest = await diarization.latestWindow(db, sessionId);
    // A window that starts after the span's end has had its say over all of it: those labels are final.
    const ready = all ? [...pending] : pending.filter((s) => latest !== null && latest.t0 > s.t1);
    for (const span of ready) {
      try {
        await judge(span);
      } catch (error) {
        // One span that fails to store must not take the others with it.
        log.error({ sessionId, t0: span.t0, err: error instanceof Error ? error.message : String(error) }, "caption span not judged");
      }
      pending = pending.filter((s) => s !== span);
    }
  }

  return {
    onFrame(event) {
      if (deps.deferred) {
        void enqueue(() => hold(event));
        return;
      }
      // The read starts now, alongside others; folding it into the spans waits its turn.
      // Caught here, not when the fold step gets to it: a store that fails meanwhile must not surface as an unhandled
      // rejection, which would take the whole process down.
      const result = slot(() => read(event)).catch((error: unknown) => {
        log.error({ sessionId, t: event.t, err: error instanceof Error ? error.message : String(error) }, "caption read failed");
        return null;
      });
      void enqueue(async () => {
        const reading = await result;
        if (reading === null) return;
        fold(reading);
        await judgeSettled();
      });
    },
    onWindow() {
      void enqueue(() => judgeSettled());
    },
    async finish(opts = {}) {
      if (opts.cancel) cancelled = true;
      await enqueue(async () => {
        if (deps.deferred) {
          await readHeld();
          await captions.dropUnusedWholes(db, sessionId);
        }
        if (open !== null) {
          const latest = await diarization.latestWindow(db, sessionId);
          pending.push(closeAt(open, latest?.t1 ?? open.lastT, config.caption_max_hold_s));
          open = null;
        }
        await judgeSettled(true);
      });
    },
  };
}

/** Reads the session's caption settings; null means this session does not name from captions. */
export function captionerFactory(llm: LlmClient): CaptionerFactory {
  return ({ db, hub, sessionId, config, kind }) => {
    const parsed = CaptionConfig.parse(config);
    if (!parsed.captions) return null;
    return createCaptioner({ db, hub, sessionId, llm, config: parsed, deferred: kind === "video" });
  };
}
