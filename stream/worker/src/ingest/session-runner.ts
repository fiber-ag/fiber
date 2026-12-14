import type { Session, SpeechEvent, StartMessage } from "../contracts";
import type { Queryable } from "../db";
import { TerminalError } from "../lib/errors";
import { childLogger } from "../lib/logger";
import { isRefusal } from "../lib/refusal";
import { nameLike } from "../pipeline/cards";
import type { Hub } from "../realtime/hub";
import * as cards from "../repositories/cards";
import * as events from "../repositories/events";
import * as segments from "../repositories/segments";
import * as sessions from "../repositories/sessions";
import * as speakers from "../repositories/speakers";
import type { Captioner, CaptionerFactory } from "./captioner";
import type { VoiceMatcher, VoiceMatcherFactory } from "./voice-matcher";
import type { Loop, LoopFactory } from "./loop";
import { createSpeakerTracker, type SpeakerTracker } from "./speaker-tracker";
import type { SpeechConnector, SpeechLink } from "./speech-client";

const log = childLogger({ module: "session-runner" });

export interface SessionRunner {
  start(sessionId: string): Promise<Session>;
  stop(sessionId: string): Promise<Session>;
  live(): string[];
  /** True from the moment a session is released until its loops' final runs (the settler's too) and its captioner's final pass have finished. */
  finishing(sessionId: string): boolean;
}

/** Persist first, publish second: what the browser sees is always already stored. */
export function createSessionRunner(deps: {
  db: Queryable;
  hub: Hub;
  connect: SpeechConnector;
  loops?: LoopFactory[];
  captioners?: CaptionerFactory;
  matchers?: VoiceMatcherFactory;
  /** A link that opened but sent no event at all within this long is closed and the session degraded. */
  firstEventTimeoutMs?: number;
  /** After that, no event of any kind for this long does the same. Speech sends a health event after every chunk it transcribes. */
  idleTimeoutMs?: number;
}): SessionRunner {
  const { db, hub, connect } = deps;
  const factories = deps.loops ?? [];
  const captioners = new Map<string, Captioner>();
  const matchers = new Map<string, VoiceMatcher>();
  const links = new Map<string, SpeechLink>();
  const seqs = new Map<string, number>();
  const pending = new Map<string, Promise<Session>>();
  const trackers = new Map<string, SpeakerTracker>();
  const loops = new Map<string, Loop[]>();
  const finishing = new Set<string>();
  const watchdogs = new Map<string, ReturnType<typeof setTimeout>>();
  const heard = new Set<string>();
  // The sessions that are video runs, for as long as they are served.
  const videos = new Set<string>();
  const firstEventTimeoutMs = deps.firstEventTimeoutMs ?? 120_000;
  const idleTimeoutMs = deps.idleTimeoutMs ?? 300_000;

  const publishSession = (session: Session) => hub.publish(session.id, { type: "session", data: session });

  // `cancel` is a user's stop: the stream-time runs a fast replay has queued are dropped, not paid for.
  const release = (sessionId: string, opts: { cancel?: boolean } = {}): boolean => {
    seqs.delete(sessionId);
    trackers.delete(sessionId);
    const watchdog = watchdogs.get(sessionId);
    if (watchdog) clearTimeout(watchdog);
    watchdogs.delete(sessionId);
    heard.delete(sessionId);
    const captioner = captioners.get(sessionId);
    captioners.delete(sessionId);
    matchers.delete(sessionId);
    const video = videos.delete(sessionId);
    const steps: (() => Promise<void>)[] = [];
    // Detached like the loops: the spans still open are judged with the labels in force now. It can still name a
    // speaker, so the session is finishing until it is done.
    const captions = captioner
      ? () =>
          captioner
            .finish({ cancel: opts.cancel })
            .catch((error: unknown) => log.error({ sessionId, err: error instanceof Error ? error.message : String(error) }, "final caption pass failed"))
      : null;
    if (captions && !video) steps.push(captions);
    const own = loops.get(sessionId) ?? [];
    loops.delete(sessionId);
    for (const loop of own) {
      // A stop keeps only the run in flight and the final pass over everything (extractor only); an end drains the
      // whole queue, so a finished replay's claims keep arriving. Detached either way: a stop must not wait on a model.
      if (opts.cancel) loop.cancelQueued();
      steps.push(() =>
        loop
          .flush()
          .catch((error: unknown) => log.error({ sessionId, err: error instanceof Error ? error.message : String(error) }, "final loop run failed"))
          .finally(() => loop.stop()),
      );
    }
    // A video run reads its captions only for the speakers its naming left without a name, so they go after every loop
    // but the last, which settles the turns (see the order of the loops in index.ts).
    if (captions && video) steps.splice(Math.max(0, steps.length - 1), 0, captions);
    // Marked before the detached runs start, so the pusher's sweep never settles a session whose own final run is in flight.
    if (steps.length > 0) {
      finishing.add(sessionId);
      // A live session's final runs are independent and go side by side. A video run's whole naming happens here, so
      // they go one after another: names are found, captions name who is left, then the turns settle.
      const all = video
        ? steps.reduce<Promise<void>>((before, step) => before.then(step), Promise.resolve())
        : Promise.all(steps.map((step) => step()));
      void all.finally(() => finishing.delete(sessionId));
    }
    return links.delete(sessionId);
  };

  async function handle(sessionId: string, event: SpeechEvent): Promise<void> {
    // Frames still queued when stop() ran must not reopen or extend a stopped session.
    if (!links.has(sessionId)) {
      log.debug({ sessionId, type: event.type }, "dropping an event for a session that is no longer live");
      return;
    }
    heard.add(sessionId);
    armWatchdog(sessionId);
    const seq = (seqs.get(sessionId) ?? 0) + 1;
    seqs.set(sessionId, seq);
    // A caption frame's bytes are stored once, in caption_frames, and a voiceprint once, on its speaker; the event log keeps the rest.
    const logged =
      event.type === "caption.frame" || event.type === "card.frame" ? { type: event.type, t: event.t, ocr_text: event.ocr_text }
      : event.type === "speaker.voices" ? { type: event.type, voices: event.voices.map((v) => ({ speaker_id: v.speaker_id, n: v.n })) }
      : event;
    await events.append(db, sessionId, seq, event.type, logged);
    switch (event.type) {
      case "session.started": {
        const session = await sessions.markStarted(db, sessionId, { startedAt: event.started_at, models: event.models });
        // What YouTube says about the video: a video run's speakers are named with it, and Fiber shows it.
        publishSession(event.media ? await sessions.setMedia(db, sessionId, event.media) : session);
        return;
      }
      case "asr.segment": {
        const words = trackers.get(sessionId)?.assign(event.words) ?? event.words.map((w) => ({ ...w, speaker_id: null }));
        const stored = await segments.insert(db, sessionId, { t0: event.t0, t1: event.t1, text: event.text, words });
        hub.publish(sessionId, { type: "segment", data: stored });
        for (const loop of loops.get(sessionId) ?? []) loop.advance(stored.t1);
        return;
      }
      case "health": {
        const { type: _type, ...rest } = event;
        hub.publish(sessionId, { type: "health", data: { ...rest, received_at: new Date().toISOString() } });
        return;
      }
      case "diar.turns":
        await trackers.get(sessionId)?.onTurns(event);
        captioners.get(sessionId)?.onWindow();
        // A video run has one of these, over the whole recording: once it is stored the run is a transcript.
        if (videos.has(sessionId)) publishSession(await sessions.markComplete(db, sessionId));
        return;
      case "caption.frame":
        captioners.get(sessionId)?.onFrame(event);
        return;
      case "card.frame":
        // Only a video run is named from cards. Every frame is kept as a time; its picture only when it may print a name.
        if (videos.has(sessionId)) await cards.insertFrame(db, sessionId, { t: event.t, ocrText: event.ocr_text, frame: nameLike(event.ocr_text) ? Buffer.from(event.frame_b64, "base64") : null });
        return;
      case "speaker.new":
        await trackers.get(sessionId)?.onNew(event);
        return;
      case "speaker.merged":
        await trackers.get(sessionId)?.onMerged(event);
        return;
      case "speaker.voices":
        await speakers.setVoices(db, sessionId, event.voices);
        await matchers.get(sessionId)?.onVoices(event.voices);
        return;
      case "session.ended": {
        const video = videos.has(sessionId);
        release(sessionId);
        if (event.reason === "error") {
          log.error({ sessionId, message: event.message }, "speech ended the session with an error");
          const message = event.message || "speech ended with an error";
          publishSession(await sessions.setError(db, sessionId, message, isRefusal(message) ? "blocked" : "failed"));
          return;
        }
        // A video run that ends without its speaker pass has no transcript: that is a failed try, said plainly.
        if (video && !(await sessions.get(db, sessionId))?.complete) {
          publishSession(await sessions.setError(db, sessionId, "the run ended before its speakers were separated", "failed"));
          return;
        }
        publishSession(await sessions.setStatus(db, sessionId, "stopped"));
        return;
      }
    }
  }

  /** Restarted by every event: a link that opened and then says nothing would hold its slot for ever. */
  function armWatchdog(sessionId: string): void {
    const old = watchdogs.get(sessionId);
    if (old) clearTimeout(old);
    const first = !heard.has(sessionId);
    const timer = setTimeout(() => void silent(sessionId, first ? "speech sent nothing" : "speech went silent"), first ? firstEventTimeoutMs : idleTimeoutMs);
    watchdogs.set(sessionId, timer);
  }

  async function silent(sessionId: string, reason: string): Promise<void> {
    const link = links.get(sessionId);
    // Released in the meantime (stop, end, close): nothing is left to degrade.
    if (!release(sessionId)) return;
    log.warn({ sessionId, reason }, "closing a speech link that went silent");
    link?.close();
    try {
      publishSession(await sessions.setDegraded(db, sessionId, reason));
    } catch (error) {
      log.error({ sessionId, err: error instanceof Error ? error.message : String(error) }, "could not mark a silent session degraded");
    }
  }

  async function onClose(sessionId: string, reason: string): Promise<void> {
    // A link we removed ourselves (stop, or session.ended) is a clean close; anything else is speech dying.
    if (!release(sessionId)) return;
    log.warn({ sessionId, reason }, "speech closed the socket while the session was live");
    publishSession(await sessions.setStatus(db, sessionId, "degraded"));
  }

  async function connectSession(session: Session): Promise<Session> {
    const sessionId = session.id;
    const speed = session.config.speed;
    // A replay's url is kept for the page's embed; speech reads the stored recording instead.
    const replayOf = session.replay_of ?? undefined;
    const start: StartMessage = {
      session_id: sessionId,
      url: replayOf ? undefined : (session.source_url ?? undefined),
      file: replayOf ? undefined : (session.source_file ?? undefined),
      replay_of: replayOf,
      speed: typeof speed === "number" ? speed : undefined,
      config: session.config,
    };
    // Built before the socket opens: a bad config or a missing prompt version fails the start with nothing to clean up.
    let own: Loop[];
    let captioner: Captioner | null;
    try {
      own = factories.map((factory) => factory({ db, hub, sessionId, config: session.config, kind: session.kind })).filter((loop): loop is Loop => loop !== null);
      captioner = deps.captioners?.({ db, hub, sessionId, config: session.config, kind: session.kind }) ?? null;
    } catch (error) {
      publishSession(await sessions.setStatus(db, sessionId, "degraded"));
      throw error;
    }
    // Numbering continues from storage so a restarted backend never reuses a stored seq.
    seqs.set(sessionId, await events.maxSeq(db, sessionId));
    trackers.set(sessionId, createSpeakerTracker({ db, hub, sessionId, bulk: session.kind === "video" }));
    if (session.kind === "video") videos.add(sessionId);
    try {
      const link = await connect(start, {
        onEvent: (event) => handle(sessionId, event),
        onClose: (reason) => onClose(sessionId, reason),
      });
      links.set(sessionId, link);
      armWatchdog(sessionId);
      if (own.length > 0) loops.set(sessionId, own);
      if (captioner) captioners.set(sessionId, captioner);
      const matcher = deps.matchers?.({ db, hub, sessionId }) ?? null;
      if (matcher) matchers.set(sessionId, matcher);
    } catch (error) {
      seqs.delete(sessionId);
      trackers.delete(sessionId);
      videos.delete(sessionId);
      publishSession(await sessions.setStatus(db, sessionId, "degraded"));
      throw error;
    }
    return session;
  }

  return {
    async start(sessionId) {
      const session = await sessions.get(db, sessionId);
      if (!session) throw new TerminalError(`session ${sessionId} not found`);
      if (links.has(sessionId)) return session;
      // A second start while the first is still connecting must not open a second socket.
      const inFlight = pending.get(sessionId);
      if (inFlight) return inFlight;
      const connecting = connectSession(session);
      pending.set(sessionId, connecting);
      try {
        return await connecting;
      } finally {
        pending.delete(sessionId);
      }
    },
    async stop(sessionId) {
      const link = links.get(sessionId);
      release(sessionId, { cancel: true });
      const session = await sessions.setStatus(db, sessionId, "stopped");
      publishSession(session);
      link?.close();
      return session;
    },
    live: () => [...links.keys()],
    finishing: (sessionId) => finishing.has(sessionId),
  };
}
