"""The one door: a WebSocket per session, a health probe, nothing else."""

import asyncio
import logging
import os
import threading
import time
from pathlib import Path
from typing import Callable

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from pydantic import ValidationError

from speech.asr import Transcriber, WhisperTranscriber
from speech.captions import CaptionFeed, CaptionGate, CardReading, LiveCaptionFeed, RapidReader, ReplayCaptionFeed, TextReader
from speech.diarizer import DEFAULT_DIAR_MODEL, Diarizer, PyannoteDiarizer
from speech.events import Health, Region, SessionEnded, StartMessage
from speech.recorder import Recorder
from speech.registry import Registry
from speech.registry_store import RegistryStore
from speech.session import run_session
from speech.source import BlockedError, FileSource, Probe, Source, SourceError, VideoSpec, YoutubeSource, ffmpeg_raw_pcm, probe_youtube

log = logging.getLogger(__name__)

WHOLE = Region(x0=0.0, y0=0.0, x1=1.0, y1=1.0)

# A video run (whole mode) has waits that send nothing: at the end of the audio it waits for its caption video to catch
# up, then for the crops still queued to be read. The worker closes a link that says nothing for 5 minutes, so while a
# video run is quiet its last health goes out again this often.
KEEPALIVE_S = 30.0
# Past this much quiet the keepalive stops, so a run that really hangs is still closed by the worker's watchdog.
MAX_QUIET_S = 30 * 60.0


# One reader for the process, like the transcriber: its models load once, on the first crop of the first session.
_shared_reader: RapidReader | None = None


def shared_reader() -> TextReader:
    global _shared_reader
    if _shared_reader is None:
        _shared_reader = RapidReader()
    return _shared_reader


def live_captions(start: StartMessage, reader_factory: Callable[[], TextReader]) -> LiveCaptionFeed:
    """A reader that fails to load turns the feed off after a few crops; the session still runs on its audio."""
    config = start.config
    reader = reader_factory()
    cards = CardReading(CaptionGate(reader, config.caption_change), config.card_lead_s, config.card_every_s) if config.cards else None
    return LiveCaptionFeed(CaptionGate(reader, config.caption_change), config.caption_region, config.caption_masks, whole=True, cards=cards)


def build_source(
    start: StartMessage, data_root: Path, reader_factory: Callable[[], TextReader] = shared_reader
) -> tuple[Source, CaptionFeed | None]:
    config = start.config
    if start.url is not None:
        if not config.captions:
            return YoutubeSource(start.url, start_s=start.start_at, max_speed=start.max_speed, live_edge=config.live_edge), None
        feed = live_captions(start, reader_factory)
        # The whole picture is read; the feed cuts the caption region from it and keeps the rest as proof of the name.
        video = VideoSpec.for_region(config.caption_every_s, WHOLE)
        source = YoutubeSource(start.url, start_s=start.start_at, max_speed=start.max_speed, video=video, on_picture=feed.push, live_edge=config.live_edge)
        return source, feed
    if start.replay_of is not None:
        directory = data_root / start.replay_of
        recording = directory / "audio.raw"
        if not recording.is_file():
            raise SourceError(f"no recording for {start.replay_of}")
        # A session recorded before captions, or with them off, has no frames.jsonl and replays as audio only.
        frames = directory / "frames.jsonl"
        feed = ReplayCaptionFeed(directory, start_s=start.start_at) if config.captions and frames.is_file() else None
        return FileSource(str(recording), speed=start.speed, spawn=ffmpeg_raw_pcm, start_s=start.start_at), feed
    assert start.file is not None
    return FileSource(start.file, speed=start.speed, start_s=start.start_at), None


def describe(error: dict) -> str:
    where = ".".join(str(part) for part in error["loc"])
    return f"{where}: {error['msg']}" if where else str(error["msg"])


async def refuse(ws: WebSocket, message: str) -> None:
    await ws.send_text(SessionEnded(reason="error", message=message).model_dump_json())
    await ws.close()


def build_registry(start: StartMessage, data_root: Path) -> tuple[Registry, RegistryStore]:
    """The leg's registry: the one it is told to inherit, or its own earlier legs', else a fresh one past the floor."""
    config = start.config
    own = RegistryStore(data_root / start.session_id)
    saved = None
    if start.registry_from is not None:
        saved = RegistryStore(data_root / start.registry_from).load()
    elif start.start_at > 0:
        saved = own.load()
    if saved is None:
        return Registry(config.match_threshold, config.merge_threshold, floor=start.speaker_floor), own
    try:
        return Registry.restore(saved, config.match_threshold, config.merge_threshold, floor=start.speaker_floor), own
    except (KeyError, TypeError, ValueError):
        return Registry(config.match_threshold, config.merge_threshold, floor=start.speaker_floor), own


def gpu_memory() -> dict | None:
    """Used and total GPU memory in MB; None where there is no CUDA (torch is imported here, as it may not be installed)."""
    try:
        import torch

        free, total = torch.cuda.mem_get_info()
        return {"used_mb": (total - free) // (1024 * 1024), "total_mb": total // (1024 * 1024)}
    except Exception:
        return None


def create_app(
    transcriber_factory: Callable[[], Transcriber],
    data_root: Path,
    diarizer_factory: Callable[[], Diarizer] | None = None,
    probe: Callable[[str], Probe] = probe_youtube,
    keepalive_s: float = KEEPALIVE_S,
    max_quiet_s: float = MAX_QUIET_S,
) -> FastAPI:
    app = FastAPI()
    state: dict = {"transcriber": None, "diarizer": None}
    lock = threading.Lock()
    # One whole-file diarization at a time, whatever the number of video sessions reading.
    whole_lock = threading.Lock()
    running: set[str] = set()

    def transcriber() -> Transcriber:
        # One model for the process: loading a large Whisper model takes seconds and gigabytes.
        with lock:
            if state["transcriber"] is None:
                state["transcriber"] = transcriber_factory()
            return state["transcriber"]

    def diarizer() -> Diarizer | None:
        if diarizer_factory is None:
            return None
        # One pipeline for the process too: pyannote holds about 10 GB of GPU memory.
        with lock:
            if state["diarizer"] is None:
                state["diarizer"] = diarizer_factory()
            return state["diarizer"]

    @app.get("/healthz")
    def healthz() -> dict:
        return {
            "status": "ok",
            "model_loaded": state["transcriber"] is not None,
            "diarizer_loaded": state["diarizer"] is not None,
            "sessions": sorted(running),
            "gpu": gpu_memory(),
        }

    @app.get("/probe")
    def probe_url(url: str) -> dict:
        """
        Whether a URL is a live stream right now. Anything else, including a failure to find out, is not live;
        `blocked` says YouTube refused the question, so the caller asks less often.
        """
        nothing = {"live": False, "video_id": None, "title": None}
        try:
            info = probe(url)
        except BlockedError as error:
            log.warning("probe of %s refused by YouTube: %s", url, error)
            return {**nothing, "blocked": True}
        except Exception as error:
            log.info("probe of %s found nothing: %s", url, error)
            return nothing
        if not info.live:
            return nothing
        return {"live": True, "video_id": info.video_id, "title": info.title}

    @app.websocket("/sessions")
    async def sessions(ws: WebSocket) -> None:
        await ws.accept()
        try:
            start = StartMessage.model_validate_json(await ws.receive_text())
        except ValidationError as error:
            await refuse(ws, describe(error.errors()[0]))
            return
        with lock:
            taken = start.session_id in running
            running.add(start.session_id)
        if taken:
            await refuse(ws, f"session {start.session_id} is already running")
            return
        captions = None
        try:
            source, captions = build_source(start, data_root)
            recorder = Recorder(data_root, start.session_id) if start.record else None
        except Exception as error:  # an unwritable data root must still answer with an event
            with lock:
                running.discard(start.session_id)
            if isinstance(captions, LiveCaptionFeed):
                captions.close()
            await refuse(ws, str(error))
            return

        def close_captions() -> None:
            # A stop must not wait for crops still queued to be read.
            if isinstance(captions, LiveCaptionFeed):
                captions.close()

        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()
        stop = threading.Event()

        def work() -> None:
            try:
                # Loaded here so a diarizer that fails to load ends this session with an error event.
                diar = diarizer() if start.config.diarize else None
                registry, store = build_registry(start, data_root)
                for event in run_session(
                    start, source, transcriber(), recorder=recorder, stop=stop, diarizer=diar,
                    registry=registry, persist=store.save, captions=captions, whole_lock=whole_lock,
                ):
                    loop.call_soon_threadsafe(queue.put_nowait, event)
            except Exception as error:  # a model that fails to load is reported, never silent
                loop.call_soon_threadsafe(queue.put_nowait, SessionEnded(reason="error", message=str(error)))
            finally:
                close_captions()
                if recorder:
                    recorder.close()
                with lock:
                    running.discard(start.session_id)
                loop.call_soon_threadsafe(queue.put_nowait, None)

        threading.Thread(target=work, daemon=True, name=f"session-{start.session_id}").start()

        async def watch_close() -> None:
            try:
                while True:
                    await ws.receive_text()
            except WebSocketDisconnect:
                stop.set()
                source.stop()
                close_captions()

        watcher = asyncio.create_task(watch_close())
        # Only a video run is kept alive: a live session that goes quiet is broken, and the worker should close it.
        keep_alive = start.config.diar_mode == "whole"
        last_health: Health | None = None
        quiet_since = time.monotonic()
        try:
            while True:
                if not keep_alive:
                    event = await queue.get()
                else:
                    try:
                        event = await asyncio.wait_for(queue.get(), timeout=keepalive_s)
                    except asyncio.TimeoutError:
                        if last_health is not None and time.monotonic() - quiet_since < max_quiet_s:
                            await ws.send_text(last_health.model_dump_json())
                        continue
                if event is None:
                    break
                if isinstance(event, Health):
                    last_health = event
                quiet_since = time.monotonic()
                await ws.send_text(event.model_dump_json())
        finally:
            # Whatever ended the loop (disconnect, shutdown, a failed send), nobody is listening any more.
            stop.set()
            source.stop()
            close_captions()
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)
            try:
                await ws.close()
            except RuntimeError:
                # The client may have closed first, and Starlette raises on a second close.
                pass

    return app


def main() -> None:
    import uvicorn

    model = os.environ.get("SPEECH_MODEL", "large-v2")
    diar_model = os.environ.get("SPEECH_DIAR_MODEL", DEFAULT_DIAR_MODEL)
    app = create_app(
        lambda: WhisperTranscriber(model=model),
        data_root=Path(os.environ.get("SPEECH_DATA", "data")),
        diarizer_factory=lambda: PyannoteDiarizer(model=diar_model),
    )
    uvicorn.run(app, host=os.environ.get("SPEECH_HOST", "127.0.0.1"), port=int(os.environ.get("SPEECH_PORT", "8100")))


if __name__ == "__main__":
    main()
