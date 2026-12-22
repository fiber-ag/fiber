"""The loop: frames in, chunks cut, chunks transcribed, events out. Pure apart from the injected clock."""

import itertools
import logging
import threading
import time
from datetime import datetime, timezone
from typing import Callable, Iterator

import numpy as np

from speech.asr import ReadOptions, Transcriber, drop_repeat, read_chunk
from speech.captions import CaptionFeed
from speech.chunker import Chunk, Chunker
from speech.clock import StreamClock
from speech.clock import SAMPLE_RATE
from speech.diarization import Diarization, diarize_whole
from speech.diarizer import Diarizer
from speech.events import CaptionFrame, Event, Health, SessionEnded, SessionStarted, StartMessage
from speech.recorder import Recorder
from speech.registry import Registry
from speech.source import Source, SourceError

log = logging.getLogger(__name__)

# How long the end of a session waits for crops still being read. A recording's backlog on the CPU can take minutes;
# a reader that hangs must not hold session.ended for ever.
CAPTION_FINISH_TIMEOUT_S = 600.0
# Whole mode holds a recording's audio until its one diarization pass, so a recording longer than this is refused.
MAX_WHOLE_S = 14400.0
# While a whole-mode session waits for its pass or is in it, it says it is alive at least this often.
KEEPALIVE_S = 30.0
# How often such a session looks up from waiting: to notice a stop, and to send that sign of life.
WHOLE_POLL_S = 1.0


def check_whole(source: Source) -> None:
    """Whole mode is for a recording of known, bounded length. A source that cannot say what it is (a file) is taken as one."""
    inspect = getattr(source, "inspect", None)
    if inspect is None:
        return
    info = inspect()
    if info.live:
        raise SourceError("this is a live stream; a video run needs a recording")
    if info.duration_s is not None and info.duration_s > MAX_WHOLE_S:
        raise SourceError(f"the video is {info.duration_s / 3600:.1f} hours long; a video run takes at most 4 hours")


def run_session(
    start: StartMessage,
    source: Source,
    transcriber: Transcriber,
    recorder: Recorder | None = None,
    now: Callable[[], float] = time.time,
    stop: threading.Event | None = None,
    diarizer: Diarizer | None = None,
    registry: Registry | None = None,
    persist: Callable[[dict], None] | None = None,
    captions: CaptionFeed | None = None,
    whole_lock: "threading.Lock | None" = None,
) -> Iterator[Event]:
    cfg = start.config
    chunker = Chunker(
        cfg.chunk_min_s, cfg.chunk_max_s, cfg.silence_s,
        cut_search_s=cfg.cut_search_s, overlap_s=cfg.chunk_overlap_s, holdback_s=cfg.chunk_holdback_s,
    )
    started_wall = now()
    use_diarization = diarizer is not None and start.config.diarize
    # A recording: nothing is labelled while it is read, and the whole file is diarized once when the read is over.
    whole = use_diarization and cfg.diar_mode == "whole"
    diarization: Diarization | None = None
    # Whole mode without a recorder keeps the audio here; with one it is read back from the recording.
    kept: list[bytes] = []
    duration_s: float | None = None

    def record(event: Event) -> Event:
        if recorder:
            recorder.write_event(event)
        return event

    read_opts = ReadOptions(prompt=cfg.asr_prompt, vad=cfg.asr_vad, gap_s=cfg.asr_gap_s)
    # The last words sent, so the next chunk does not repeat one heard either side of the boundary.
    last_words: list = []

    def transcribe(chunk: Chunk) -> Iterator[Event]:
        before = now()
        segment = read_chunk(transcriber, chunk, read_opts)
        # Only overlapping chunks hear a word twice; without overlap a repeat at the join was said twice.
        if len(chunk.context):
            segment = drop_repeat(segment, last_words)
        if segment:
            last_words[:] = segment.words[-3:]
        asr_ms = (now() - before) * 1000.0
        if segment:
            yield record(segment)
        yield record(Health(
            t=clock.t,
            lag_s=round((now() - started_wall) - (chunk.t1 - first_t), 3),
            gpu_ms_asr=round(asr_ms, 1),
            gpu_ms_diar=diarization.gpu_ms if diarization is not None else 0.0,
            buffer_s=chunker.buffered_s,
            behind_s=(
                round(now() - (source.broadcast_start + clock.t), 3) if source.broadcast_start is not None else None
            ),
            duration_s=duration_s,
        ))

    def alive(phase: str) -> Event:
        return record(Health(t=clock.t, lag_s=0.0, gpu_ms_asr=0.0, buffer_s=0.0, phase=phase, duration_s=duration_s))

    def whole_audio() -> np.ndarray:
        if recorder:
            samples = recorder.audio()
        else:
            # Stream time 0 is the start of the recording, whatever second this read began at.
            samples = np.concatenate([np.zeros(int(first_t * SAMPLE_RATE), dtype=np.int16), np.frombuffer(b"".join(kept), dtype=np.int16)])
            kept.clear()
        return samples.astype(np.float32) / 32768.0

    def whole_pass() -> Iterator[Event | None]:
        """The one diarization of a recording. Yields its events, signs of life while it waits and works, and None if stopped."""
        last = now()

        def due() -> bool:
            nonlocal last
            if now() - last < KEEPALIVE_S:
                return False
            last = now()
            return True

        halted = lambda: stop is not None and stop.is_set()  # noqa: E731
        # One whole file at a time: two would not fit on the GPU beside the live sessions.
        while whole_lock is not None and not whole_lock.acquire(timeout=WHOLE_POLL_S):
            if halted():
                yield None
                return
            if due():
                yield alive("waiting")
        result: dict = {}

        def work() -> None:
            try:
                book = registry if registry is not None else Registry(cfg.match_threshold, cfg.merge_threshold)
                result["events"] = diarize_whole(cfg, diarizer, whole_audio(), book, now)
                if persist is not None:
                    try:
                        persist(book.snapshot())
                    except OSError:
                        pass  # a full disk must not lose the speakers just found
            except Exception as error:
                result["error"] = error
            finally:
                # Given back here, not by the session: a session stopped mid-pass leaves while the GPU is still busy.
                if whole_lock is not None:
                    whole_lock.release()

        worker = threading.Thread(target=work, daemon=True, name=f"whole-{start.session_id}")
        worker.start()
        yield alive("diarizing")
        while True:
            worker.join(timeout=WHOLE_POLL_S)
            if not worker.is_alive():
                break
            if halted():
                yield None
                return
            if due():
                yield alive("diarizing")
        if "error" in result:
            raise result["error"]
        for event in result["events"]:
            yield record(event)

    def caption_frames(upto_t: float) -> Iterator[Event]:
        if captions is None:
            return
        for frame in captions.take(upto_t):
            # A card's picture is not kept for a replay: a replay reads no cards.
            if recorder and isinstance(frame, CaptionFrame):
                recorder.write_crop(frame)
            yield record(frame)

    def ended(event: SessionEnded) -> SessionEnded:
        # The event already carries the first error; failing to write it must not replace that error.
        try:
            record(event)
        except OSError:
            pass
        return event

    def started_at() -> str:
        # A live-edge source knows the wall-clock time of its first sample; any other session starts when it is run.
        first_sample = getattr(source, "first_sample_at", None)
        moment = datetime.fromtimestamp(first_sample, timezone.utc) if first_sample is not None else datetime.now(timezone.utc)
        return moment.isoformat()

    def started(start_at: float) -> SessionStarted:
        return record(SessionStarted(
            session_id=start.session_id,
            started_at=started_at(),
            source=source.describe(),
            models={"asr": transcriber.name, **({"diarization": diarizer.name} if use_diarization else {})},
            config=start.config,
            start_at=start_at,
            broadcast_start=source.broadcast_start,
            media=getattr(source, "media", None) if whole else None,
        ))

    first_t = start.start_at
    stopped = False
    try:
        try:
            if whole:
                check_whole(source)
            frames = iter(source.frames())
            first = next(frames)
        except StopIteration:
            # Nothing to read (for instance a resume past the end of a recording): started, then over.
            yield started(start.start_at)
            yield record(SessionEnded(reason="source_ended"))
            return
        except Exception:
            yield started(start.start_at)
            raise
        # The source knows where its first frame sits on the stream clock only once it has found it.
        first_t = source.first_t
        clock = StreamClock(start_s=first_t)
        if recorder and (first_t > 0 or start.start_at > 0):
            recorder.align(first_t)
        if whole:
            duration_s = getattr(source, "duration_s", None)
        elif use_diarization:
            diarization = Diarization(start.config, diarizer, now, start_t=first_t, registry=registry, persist=persist)
        yield started(first_t)
        for raw in itertools.chain([first], frames):
            # A frame is processed only if it ends by stop_at; the one that would pass it ends the session.
            if start.stop_at is not None and clock.t + len(raw) / 2 / clock.sample_rate > start.stop_at + 1e-9:
                source.stop()
                break
            if stop is not None and stop.is_set():
                stopped = True
                source.stop()
                break
            if recorder:
                recorder.write_audio(raw)
            elif whole:
                kept.append(raw)
            if whole and clock.t >= MAX_WHOLE_S:
                # A file cannot say how long it is before it is read; one that runs past the limit ends here.
                raise SourceError("the recording runs past 4 hours; a video run takes at most 4 hours")
            frame = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            t0, _ = clock.advance(len(frame))
            chunk = chunker.push(frame, t0)
            if chunk:
                yield from transcribe(chunk)
            if diarization is not None:
                for event in diarization.push(frame, clock.t):
                    yield record(event)
            # A crop is handed on once the audio has reached its time, so frames and audio stay in step at any speed.
            yield from caption_frames(clock.t)
        # A source told to stop ends its frames quietly; that is still a stop, not the end of the stream.
        if stop is not None and stop.is_set():
            stopped = True
        tail = chunker.flush()
        if tail:
            yield from transcribe(tail)
        if diarization is not None and not stopped:
            for event in diarization.finish(clock.t):
                yield record(event)
        if whole and not stopped:
            for event in whole_pass():
                if event is None:
                    stopped = True
                    break
                yield event
        if captions is not None and not stopped:
            # The video can run ahead of what has been read; a recording's last captions are still worth having.
            if not captions.finish(timeout=CAPTION_FINISH_TIMEOUT_S):
                log.warning("caption reader still busy after %.0f s; ending without its last crops", CAPTION_FINISH_TIMEOUT_S)
        # At a clean end every crop read is handed on, up to stop_at for a leg that has one.
        last = clock.t if stopped else (start.stop_at if start.stop_at is not None else float("inf"))
        yield from caption_frames(last)
        yield record(SessionEnded(reason="stopped" if stopped else "source_ended"))
    except Exception as error:
        yield ended(SessionEnded(reason="error", message=str(error)))
    finally:
        # A consumer that closes early (socket gone) must still release the source.
        source.stop()
