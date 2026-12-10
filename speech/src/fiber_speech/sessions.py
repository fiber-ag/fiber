import statistics
import threading
import time
import traceback
from collections import deque
from collections.abc import Callable, Iterable

from .feed import Chunk, Feed, vod_chunks
from .store import Store


# ponytail: fixed headroom; make it a flag if one box needs to run hotter or cooler.
LOAD_LIMIT = 0.8


class Full(Exception):
    """The GPU cannot take another session without every session falling behind live."""


class Manager:
    """Runs one ingest thread per active session.

    A session is one broadcast, keyed by its watch URL, so a channel's /live URL starts at most one session per broadcast.
    A user stop, or the broadcast ending, marks the session stopped once its thread has written its last chunk. A service
    shutdown leaves the status alone, so the next start resumes every session that was starting or live.

    Sessions share one GPU, so a new one is admitted only while the measured GPU seconds per audio second (rtf), times the
    sessions running plus the new one, stays under LOAD_LIMIT. Until a chunk has been measured, only one session runs.

    A video session is one upload, read from vod(url, offset) as fast as the GPU takes it; its clock is the position in
    the upload and its start the upload time. The end of the file stops it; a user stop before the end is an error, so
    Fiber retries it whole. A restart resumes it at its last segment's end.
    """

    def __init__(self, store: Store, engine, connect: Callable[[str], Iterable[bytes]], probe: Callable[[str], str], chunk_s: float = 30.0,
                 vod: Callable[[str, float], tuple[float | None, Iterable[bytes]]] | None = None):
        self.store, self.engine, self.connect, self.probe, self.chunk_s, self.vod = store, engine, connect, probe, chunk_s, vod
        self.workers: dict[str, tuple[threading.Thread, threading.Event]] = {}
        self.user_stopped: set[str] = set()
        self.lock = threading.Lock()
        self.rtfs: deque[float] = deque(maxlen=20)

    def rtf(self) -> float | None:
        return statistics.fmean(list(self.rtfs)) if self.rtfs else None

    def capacity(self) -> int | None:
        rtf = self.rtf()
        return None if rtf is None else int(LOAD_LIMIT / max(rtf, 1e-6))

    def start(self, url: str, source_id: str | None = None, video_id: str | None = None, started_at: float | None = None) -> str:
        """A live session for whatever url is broadcasting now, or, given video_id, a video session for that upload."""
        kind = "video" if video_id else "live"
        video_id = video_id or self.probe(url)
        url = f"https://www.youtube.com/watch?v={video_id}"
        with self.lock:
            if existing := self.store.active(url):
                return existing[0]
            if self.workers and (self.rtf() is None or (len(self.workers) + 1) * self.rtf() > LOAD_LIMIT):
                raise Full(f"{len(self.workers)} sessions use the GPU; measured capacity is {self.capacity()}")
            sid = self.store.create(url, video_id, self.engine.model, self.engine.diarization, source_id, kind, started_at)
            self.spawn(sid)
        return sid

    def resume(self) -> None:
        with self.lock:
            for sid in self.store.active():
                self.spawn(sid)

    def stop(self, sid: str) -> None:
        with self.lock:
            worker = self.workers.get(sid)
            self.user_stopped.add(sid)
        if worker:
            worker[1].set()
        else:
            self.store.update(sid, status="stopped")

    def shutdown(self, timeout: float = 10.0) -> None:
        workers = list(self.workers.values())
        for _, stop in workers:
            stop.set()
        for thread, _ in workers:
            thread.join(timeout)

    def spawn(self, sid: str) -> None:
        stop = threading.Event()
        thread = threading.Thread(target=self.run, args=(sid, stop), name=f"session-{sid[:8]}", daemon=True)
        self.workers[sid] = (thread, stop)
        thread.start()

    def transcribe(self, sid: str, transcriber, chunk: Chunk) -> str:
        tic, compute = time.perf_counter(), transcriber.compute
        segments = transcriber.process(chunk)
        took, rtf = time.perf_counter() - tic, (transcriber.compute - compute) / chunk.seconds
        with self.lock:
            self.rtfs.append(rtf)
        last_seq = self.store.append(sid, segments)
        self.store.save_voices(sid, transcriber.voices())
        return f"{sid[:8]} t={chunk.t0:7.1f}s {len(segments):2d} segments seq {last_seq}  process {took:4.1f}s RTF {rtf:.3f}"

    def run(self, sid: str, stop: threading.Event) -> None:
        s = self.store.get(sid)
        transcriber = self.engine.open(self.store.load_voices(sid))
        try:
            if s.kind == "video":
                return self.run_video(s, transcriber, stop)
            feed = Feed(lambda: self.connect(s.url), self.chunk_s, stop=stop, started_at=s.started_at, t=s.last_t1)
            for chunk in feed:
                if s.started_at is None:
                    self.store.update(sid, started_at=feed.started_at, status="live")
                    s = self.store.get(sid)
                line = self.transcribe(sid, transcriber, chunk)
                lag = time.time() - feed.started_at - (chunk.t0 + chunk.seconds)
                print(f"{line}  lag {lag:5.1f}s  reconnects {feed.reconnects}", flush=True)
            if sid in self.user_stopped or not stop.is_set():
                self.store.update(sid, status="stopped")
        except Exception as err:
            traceback.print_exc()
            self.store.update(sid, status="error", error=repr(err))
        finally:
            with self.lock:
                self.workers.pop(sid, None)

    def run_video(self, s, transcriber, stop: threading.Event) -> None:
        uploaded, pcm = self.vod(s.url, s.last_t1)
        # yt-dlp's exact upload time beats Fiber's (a listing's approximate date); a resumed session keeps the one it has.
        # ponytail: an upload with neither is clocked from now; said_at is then the transcription time.
        started = s.started_at if s.status != "starting" else uploaded or s.started_at or time.time()
        self.store.update(s.id, started_at=started, status="live")
        if s.last_t1:
            print(f"{s.id[:8]} resuming {s.video_id} at t={s.last_t1:.1f}s", flush=True)
        try:
            for chunk in vod_chunks(pcm, self.chunk_s, stop, s.last_t1):
                print(f"{self.transcribe(s.id, transcriber, chunk)}  video {s.video_id}", flush=True)
        finally:
            if close := getattr(pcm, "close", None):
                close()  # kills ffmpeg on a stop instead of waiting for garbage collection
        if not stop.is_set():
            self.store.update(s.id, status="stopped")
        elif s.id in self.user_stopped:
            self.store.update(s.id, status="error", error=f"stopped before the end of {s.video_id}")
