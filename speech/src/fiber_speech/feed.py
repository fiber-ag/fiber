import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime

import yt_dlp

RATE = 16_000
BYTES_PER_S = RATE * 2


class StreamEnded(Exception):
    """The broadcast is over, so the feed ends instead of reconnecting."""


@dataclass(frozen=True)
class Chunk:
    t0: float
    pcm: bytes

    @property
    def seconds(self) -> float:
        return len(self.pcm) / BYTES_PER_S


class Feed:
    """Cuts one or more audio connections into chunks on a single session clock.

    t is seconds since the session's first decoded sample. A reconnect, or a resume after a service restart,
    continues the clock at the later of where the audio stopped and the wall time since t=0, so audio missed
    during the gap leaves a hole instead of pulling later speech earlier than it was said.
    """

    def __init__(
        self,
        connect: Callable[[], Iterable[bytes]],
        chunk_s: float = 30.0,
        stop: threading.Event | None = None,
        now: Callable[[], float] = time.time,
        sleep: Callable[[float], object] | None = None,
        max_failures: int = 8,
        started_at: float | None = None,
        t: float = 0.0,
    ):
        self.connect, self.now, self.max_failures = connect, now, max_failures
        self.stop = stop or threading.Event()
        self.sleep = sleep or self.stop.wait
        self.chunk_bytes = int(chunk_s * RATE) * 2
        self.started_at = started_at
        self.t = t
        self.reconnects = 0

    def __iter__(self) -> Iterator[Chunk]:
        failures = 0
        while not self.stop.is_set():
            buf = bytearray()
            t0: float | None = None
            try:
                for piece in self.connect():
                    if self.stop.is_set():
                        return
                    if not piece:
                        continue
                    if t0 is None:
                        arrived = self.now()
                        self.started_at = self.started_at or arrived
                        t0 = max(self.t, arrived - self.started_at)
                    buf += piece
                    while len(buf) >= self.chunk_bytes:
                        yield Chunk(t0, bytes(buf[: self.chunk_bytes]))
                        del buf[: self.chunk_bytes]
                        t0 += self.chunk_bytes / BYTES_PER_S
            except StreamEnded:
                return
            except Exception as err:
                print(f"audio connection failed: {err}", file=sys.stderr, flush=True)
            if t0 is not None:
                tail = bytes(buf[: len(buf) // 2 * 2])
                if len(tail) >= BYTES_PER_S:
                    yield Chunk(t0, tail)
                self.t = t0 + len(tail) / BYTES_PER_S
            failures = 0 if t0 is not None else failures + 1
            if failures >= self.max_failures:
                raise RuntimeError(f"no audio after {failures} attempts")
            self.reconnects += 1
            self.sleep(min(60, 2**failures))


def vod_chunks(pcm: Iterable[bytes], chunk_s: float = 30.0, stop: threading.Event | None = None, t: float = 0.0) -> Iterator[Chunk]:
    """An upload read as fast as it decodes: the clock is the position in the audio, starting at t, and the end of the
    file ends the feed. A tail under a second is dropped, as on a live reconnect."""
    chunk_bytes = int(chunk_s * RATE) * 2
    buf = bytearray()
    for piece in pcm:
        if stop is not None and stop.is_set():
            return
        buf += piece
        while len(buf) >= chunk_bytes:
            yield Chunk(t, bytes(buf[:chunk_bytes]))
            del buf[:chunk_bytes]
            t += chunk_bytes / BYTES_PER_S
    tail = bytes(buf[: len(buf) // 2 * 2])
    if len(tail) >= BYTES_PER_S:
        yield Chunk(t, tail)


class Silent:
    """yt-dlp prints errors to stderr even when quiet; callers already log the exception it raises."""

    def debug(self, msg: str) -> None: ...
    info = warning = error = debug


def resolve(url: str) -> dict:
    opts = {"format": "bestaudio/best", "quiet": True, "no_warnings": True, "noplaylist": True,
            "js_runtimes": {"deno": {}, "node": {}}, "logger": Silent()}
    with yt_dlp.YoutubeDL(opts) as ydl:
        return ydl.extract_info(url, download=False)


def live_video_id(url: str) -> str:
    """The id of the broadcast live at url now, which may be a watch URL or a channel's /live page."""
    try:
        info = resolve(url)
    except yt_dlp.utils.DownloadError as err:
        if isinstance(err.exc_info[1], yt_dlp.utils.GeoRestrictedError):
            raise ValueError(f"{url} is blocked in this region") from err
        raise ValueError(f"{url} is not live: {str(err).removeprefix('ERROR: ')}") from err
    if info.get("live_status") != "is_live":
        raise ValueError(f"{url} is not live: {info.get('live_status')}")
    return info["id"]


def upload_time(info: dict) -> float | None:
    for key in ("timestamp", "release_timestamp"):
        if isinstance(info.get(key), (int, float)):
            return float(info[key])
    d = info.get("upload_date") or ""
    return datetime.strptime(d, "%Y%m%d").replace(tzinfo=UTC).timestamp() if len(d) == 8 and d.isdigit() else None


def vod_audio(url: str, offset: float = 0.0) -> tuple[float | None, Iterator[bytes]]:
    """An upload's time and its audio from offset seconds to the end, 16 kHz mono s16le, decoded as fast as it is read.

    ffmpeg seeks the input (-ss before -i), so a resumed session skips what it already transcribed without decoding it.
    """
    info = resolve(url)
    if info.get("live_status") in ("is_live", "is_upcoming"):
        raise ValueError(f"{url} is {info['live_status']}, not an upload")
    headers = "".join(f"{k}: {v}\r\n" for k, v in (info.get("http_headers") or {}).items())
    args = ["ffmpeg", "-hide_banner", "-loglevel", "error", *(["-headers", headers] if headers else []),
            *(["-ss", f"{offset:.3f}"] if offset > 0 else []), "-i", info["url"],
            "-vn", "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"]

    def pcm() -> Iterator[bytes]:
        proc = subprocess.Popen(args, stdout=subprocess.PIPE, stdin=subprocess.DEVNULL)
        try:
            while piece := proc.stdout.read1(65_536):
                yield piece
            # A download cut short also closes stdout; only a clean exit is the end of the upload.
            if proc.wait() != 0:
                raise RuntimeError(f"ffmpeg exited {proc.returncode} reading {url}")
        finally:
            proc.kill()
            proc.wait()

    return upload_time(info), pcm()


def ffmpeg_audio(url: str) -> Iterator[bytes]:
    """One connection: re-resolves the expiring HLS URL, then decodes from the live edge to 16 kHz mono s16le.

    Once the broadcast ends the URL resolves to its replay, which is not decoded: that would transcribe it again from the start.
    """
    info = resolve(url)
    if info.get("live_status") != "is_live":
        raise StreamEnded(info.get("live_status"))
    hls = info["url"]
    args = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-live_start_index", "-1", "-i", hls,
            "-vn", "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"]
    proc = subprocess.Popen(args, stdout=subprocess.PIPE, stdin=subprocess.DEVNULL)
    try:
        while piece := proc.stdout.read1(65_536):
            yield piece
    finally:
        proc.kill()
        proc.wait()
