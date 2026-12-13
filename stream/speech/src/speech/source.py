"""Where audio comes from: a YouTube URL (a recording or a live stream), or a file. Both yield s16le frames."""

import json
import logging
import math
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import BinaryIO, Callable, Iterator, Protocol

import numpy as np

from speech.clock import FRAME_SAMPLES, SAMPLE_RATE
from speech.events import Chapter, Media, Region

log = logging.getLogger(__name__)

FRAME_BYTES = FRAME_SAMPLES * 2
FRAME_S = FRAME_SAMPLES / SAMPLE_RATE


class SourceError(Exception):
    pass


class BlockedError(SourceError):
    """YouTube refused the lookup itself (a bot check or a rate limit). Asking again soon only makes that worse."""


# What yt-dlp prints when YouTube refuses the address it is asked from.
REFUSALS = ("Sign in to confirm", "not a bot", "HTTP Error 429", "Too Many Requests")


def lookup_error(what: str, stderr: str) -> SourceError:
    kind = BlockedError if any(sign in stderr for sign in REFUSALS) else SourceError
    return kind(f"{what}: {stderr.strip()[-500:]}")


class Source(Protocol):
    # Stream time of the first frame; set by the source before it yields that frame.
    first_t: float
    # Unix seconds at which the broadcast began; None unless the source is live.
    broadcast_start: float | None

    def frames(self) -> Iterator[bytes]: ...
    def stop(self) -> None: ...
    def describe(self) -> dict[str, str]: ...


def read_frames(stream: BinaryIO) -> Iterator[bytes]:
    buffer = b""
    while True:
        data = stream.read(FRAME_BYTES - len(buffer))
        if not data:
            return
        buffer += data
        if len(buffer) == FRAME_BYTES:
            yield buffer
            buffer = b""


# --remote-components: yt-dlp's JS-challenge solver; without it YouTube hides some formats.
YTDLP = ["yt-dlp", "--no-playlist", "--no-warnings", "--remote-components", "ejs:github", "-f", "bestaudio/best"]
# Video for captions: a second read of the same URL, video only, up to 720p. yt-dlp cannot mux a live-from-start read
# to stdout, so audio and video are read apart; both start at the stream's first second, so frame n * every_s and the
# audio's sample count are on the same clock. At the live edge the two reads start wherever the stream has got to, and
# the manifests' own clocks say how far apart that is (edge_start).
VIDEO_FORMAT = "bv*[height<=720]/bv*"
# A recording's video read that hands on no picture for this long after its audio ended is given up.
VIDEO_STALL_S = 60.0
PCM_OUT = ["-vn", "-ac", "1", "-ar", str(SAMPLE_RATE), "-acodec", "pcm_s16le", "-f", "s16le", "-"]
FFMPEG = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin"]


@dataclass(frozen=True)
class Probe:
    """What YouTube says the URL is right now."""

    live: bool
    # Seconds, for a recording; None for a live stream, whose length is not known yet.
    duration_s: float | None
    # The audio the resolver picked: a media file for a recording, the manifest at its live edge for a live stream.
    media_url: str
    # Unix seconds at which a live broadcast began, when YouTube says; None if unknown.
    started_at: float | None = None
    # YouTube's id and title for the video, when it says.
    video_id: str | None = None
    title: str | None = None
    media: Media | None = None


def floor_to_frame(seconds: float) -> float:
    return math.floor(seconds / FRAME_S) * FRAME_S


def _text(value) -> str | None:
    return value if isinstance(value, str) and value != "" else None


def _number(value) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _published(info: dict) -> str | None:
    stamp = _number(info.get("release_timestamp")) or _number(info.get("timestamp"))
    if stamp is not None:
        return datetime.fromtimestamp(stamp, timezone.utc).isoformat()
    day = _text(info.get("upload_date"))
    try:
        return datetime.strptime(day, "%Y%m%d").replace(tzinfo=timezone.utc).isoformat() if day else None
    except ValueError:
        return None


def media_of(info: dict) -> Media:
    chapters = [
        Chapter(t0=float(c["start_time"]), title=c["title"])
        for c in info.get("chapters") or []
        if isinstance(c, dict) and _number(c.get("start_time")) is not None and _text(c.get("title"))
    ]
    return Media(
        title=_text(info.get("title")), channel=_text(info.get("channel")), channel_id=_text(info.get("channel_id")),
        description=_text(info.get("description")), chapters=chapters,
        tags=[t for t in info.get("tags") or [] if isinstance(t, str)],
        published_at=_published(info), duration_s=_number(info.get("duration")),
    )


def probe_youtube(url: str) -> Probe:
    """One lookup: what the URL is right now, the audio to read, and what YouTube says about the video."""
    try:
        result = subprocess.run([*YTDLP, "--dump-single-json", url], capture_output=True, text=True, timeout=90)
    except subprocess.TimeoutExpired as exc:
        raise SourceError("yt-dlp timed out resolving the stream") from exc
    if result.returncode != 0:
        raise lookup_error("yt-dlp failed", result.stderr)
    try:
        info = json.loads(result.stdout)
    except ValueError:
        info = None
    if not isinstance(info, dict):
        raise SourceError("yt-dlp resolved no stream URL")
    # A format that is two files has no URL of its own; the first listed is the one a plain read would open.
    parts = info.get("requested_formats") or []
    media_url = info.get("url") or (parts[0].get("url") if parts and isinstance(parts[0], dict) else None)
    if not isinstance(media_url, str) or not media_url.startswith("http"):
        raise SourceError("yt-dlp resolved no stream URL")
    return Probe(
        live=info.get("live_status") == "is_live", duration_s=_number(info.get("duration")), media_url=media_url,
        started_at=_number(info.get("release_timestamp")), video_id=_text(info.get("id")), title=_text(info.get("title")),
        media=media_of(info),
    )


def _seek(start_s: float) -> list[str]:
    return ["-ss", str(start_s)] if start_s > 0 else []


def ffmpeg_pcm_args(input_url: str, start_s: float = 0.0) -> list[str]:
    return [*FFMPEG, *_seek(start_s), "-i", input_url, *PCM_OUT]


def ffmpeg_pcm(input_url: str, start_s: float = 0.0) -> subprocess.Popen:
    return subprocess.Popen(ffmpeg_pcm_args(input_url, start_s), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)


@dataclass(frozen=True)
class VideoSpec:
    """Frames of the caption region, one every `every_s` of stream time, as rgb24 of `width` x `height`."""

    every_s: float
    region: Region
    width: int
    height: int

    @staticmethod
    def for_region(every_s: float, region: Region) -> "VideoSpec":
        # The frame is scaled to 1280x720 first, so the crop has the same pixel size for every source.
        even = lambda v: max(2, int(round(v / 2)) * 2)  # noqa: E731
        return VideoSpec(every_s, region, even(1280 * (region.x1 - region.x0)), even(720 * (region.y1 - region.y0)))

    def filter(self) -> str:
        x, y = int(round(1280 * self.region.x0)), int(round(720 * self.region.y0))
        x, y = min(x, 1280 - self.width), min(y, 720 - self.height)
        return f"fps=1/{self.every_s},scale=1280:720,crop={self.width}:{self.height}:{x}:{y}"


class Pipeline:
    """yt-dlp feeding ffmpeg, behind the three things a source needs from a process."""

    def __init__(self, first: subprocess.Popen, last: subprocess.Popen, video: "Pipeline | None" = None, scratch: str | None = None) -> None:
        self._first = first
        self._last = last
        # yt-dlp's fragment files for this read; removed once the read is over.
        self._scratch = scratch
        self.stdout = last.stdout
        # The video read beside it, for caption frames: its stdout is rgb24 frames. It never decides how the audio ends.
        self._video = video
        self.video = video.stdout if video is not None else None

    def wait(self, timeout: float | None = None) -> int:
        # The decoder exits cleanly whenever its input ends, so a download that died shows only in the downloader's code.
        code = self._last.wait(timeout=timeout) or self._first.wait(timeout=timeout)
        self._clean()
        return code

    def _clean(self) -> None:
        if self._scratch is not None:
            shutil.rmtree(self._scratch, ignore_errors=True)

    def kill(self) -> None:
        self._first.kill()
        self._last.kill()
        self.end_video()
        self._clean()

    def end_video(self) -> None:
        """The audio read is over, so its video read is too; its thread then sees the stream end. Safe to repeat."""
        if self._video is None:
            return
        try:
            self._video.kill()
            self._video.wait(timeout=5)
        except Exception as error:  # a video process that will not die must not keep the audio from moving on
            log.warning("video read did not end cleanly: %s", error)
        finally:
            self._video._clean()


def ytdlp_pipe(url: str, live: bool, video: VideoSpec | None = None) -> Pipeline:
    """
    The whole of a YouTube video, from its first second, as yt-dlp downloads it and ffmpeg decodes it.

    yt-dlp fetches in ranges, which YouTube serves at full speed: a 22 minute recording arrives in seconds, where
    ffmpeg reading the media URL itself is throttled to about playback speed. For a live stream, --live-from-start
    downloads everything broadcast so far as fast as it can and then keeps up with the stream, which is how a stage
    that has been live for two hours is transcribed from the start and then followed in real time.
    """
    from_start = ["--live-from-start"] if live else []

    def pipe(fmt: list[str], out: list[str], video: Pipeline | None = None) -> Pipeline:
        # A live read keeps its fragments on disk under fixed names (`--Frag1`); two reads in one directory would
        # overwrite each other's, so each read gets its own.
        scratch = tempfile.mkdtemp(prefix="yt-read-")
        downloader = subprocess.Popen(
            [*YTDLP, *fmt, *from_start, "-P", f"temp:{scratch}", "-o", "-", url], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=scratch
        )
        decoder = subprocess.Popen([*FFMPEG, "-i", "pipe:0", *out], stdin=downloader.stdout, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        # The decoder holds the pipe now; closing our copy lets the downloader see a broken pipe if the decoder dies.
        downloader.stdout.close()
        return Pipeline(downloader, decoder, video=video, scratch=scratch)

    frames = None
    if video is not None:
        # The last -f wins, so this replaces the audio format in YTDLP.
        frames = pipe(["-f", VIDEO_FORMAT], ["-an", "-vf", video.filter(), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
    return pipe([], PCM_OUT, video=frames)


def read_pictures(stream: BinaryIO, spec: VideoSpec, emit: Callable[[float, np.ndarray], None]) -> None:
    """Every frame on the stream, until it ends; frame n is at stream time n * every_s, as the read starts at the top."""
    size = spec.width * spec.height * 3
    n = 0
    while True:
        data = stream.read(size)
        if len(data) < size:
            return
        emit(round(n * spec.every_s, 3), np.frombuffer(data, dtype=np.uint8).reshape(spec.height, spec.width, 3))
        n += 1


# ffmpeg begins a live HLS read this many segments before the manifest's end (its live_start_index default of -3).
HLS_LIVE_START = 3


def edge_start_of(manifest: str) -> float | None:
    """
    The broadcast time, in unix seconds, at which ffmpeg starts reading this live HLS manifest; None when the manifest
    does not date its segments. The manifest dates its first segment and gives each one's length.
    """
    dated: float | None = None
    lengths: list[float] = []
    for line in manifest.splitlines():
        if line.startswith("#EXT-X-PROGRAM-DATE-TIME:") and dated is None and not lengths:
            try:
                dated = datetime.fromisoformat(line.split(":", 1)[1].strip().replace("Z", "+00:00")).timestamp()
            except ValueError:
                return None
        elif line.startswith("#EXTINF:"):
            try:
                lengths.append(float(line.split(":", 1)[1].split(",")[0]))
            except ValueError:
                return None
    if dated is None or not lengths:
        return None
    return dated + sum(lengths[: max(0, len(lengths) - HLS_LIVE_START)])


def edge_start(manifest_url: str) -> float | None:
    """edge_start_of the manifest at this URL, read now; None when it cannot be read."""
    try:
        with urllib.request.urlopen(manifest_url, timeout=10) as response:
            return edge_start_of(response.read().decode("utf-8", "replace"))
    except Exception as error:  # captions are a bonus; the audio read goes on without them
        log.warning("live manifest not read: %s", error)
        return None


def edge_pictures(url: str, spec: VideoSpec) -> tuple[float | None, subprocess.Popen]:
    """The caption frames of a live stream from its edge on, as rgb24 on stdout, and the broadcast time of the first."""
    try:
        result = subprocess.run([*YTDLP, "-f", VIDEO_FORMAT, "--print", "%(url)s", url], capture_output=True, text=True, timeout=90)
    except subprocess.TimeoutExpired as exc:
        raise SourceError("yt-dlp timed out resolving the video") from exc
    media_url = result.stdout.strip().splitlines()[-1] if result.returncode == 0 and result.stdout.strip() else ""
    if not media_url.startswith("http"):
        raise lookup_error("yt-dlp resolved no video URL", result.stderr)
    start = edge_start(media_url)
    args = [*FFMPEG, "-i", media_url, "-an", "-vf", spec.filter(), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    return start, subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)


def ffmpeg_raw_pcm_args(path: str, start_s: float = 0.0) -> list[str]:
    return [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin",
        *_seek(start_s),
        "-f", "s16le", "-ar", str(SAMPLE_RATE), "-ac", "1",
        "-i", path, "-vn", "-ac", "1", "-ar", str(SAMPLE_RATE), "-acodec", "pcm_s16le", "-f", "s16le", "-",
    ]


def ffmpeg_raw_pcm(path: str, start_s: float = 0.0) -> subprocess.Popen:
    """A recording this service wrote: headerless PCM that ffmpeg cannot probe, so its format is given."""
    return subprocess.Popen(ffmpeg_raw_pcm_args(path, start_s), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)


def _end(proc) -> None:
    try:
        proc.kill()
    finally:
        proc.wait(timeout=5)


def _exit_code(proc) -> int:
    """How a process that reached the end of its output finished. One that will not exit is killed and counts as failed."""
    try:
        return proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
        _end(proc)
        return -1


# After YouTube refuses a lookup, the caption video is not looked up again for this long.
BLOCKED_WAIT_S = 30 * 60.0
# A recording is over when it has delivered its length, give or take the container's rounding.
END_SLACK_S = 5.0
# Reads from the start that must come back empty in a row before a live stream counts as having no rewind: one empty
# read is as likely a transient failure, and taking it for no rewind would turn a resume's catch-up into a gap.
NO_REWIND_AFTER = 3
# Pacing credit a stalled consumer may spend at once, in seconds of real time: after a stall the source bursts this
# much at most, then paces again, instead of pouring out everything the stall would have allowed.
PACE_CREDIT_S = 1.0


class YoutubeSource:
    """
    A YouTube URL, read from its first second to its latest, whatever it is.

    A recording is read once, as fast as the consumer takes it, and the source ends when the recording does. A live
    stream is read from the start of the broadcast at full speed until it has caught up, then in real time, and the
    source ends when the broadcast does. After a dropped connection the audio already delivered is read past and
    never delivered twice: the caller's clock is a count of the frames delivered.
    """

    def __init__(
        self,
        url: str,
        start_s: float = 0.0,
        max_speed: float | None = None,
        probe: Callable[[str], Probe] = probe_youtube,
        spawn: Callable[[str, bool, VideoSpec | None], Pipeline] = ytdlp_pipe,
        spawn_edge: Callable[[str], subprocess.Popen] = ffmpeg_pcm,
        spawn_edge_video: Callable[[str, VideoSpec], tuple[float | None, subprocess.Popen]] = edge_pictures,
        edge_start: Callable[[str], float | None] = edge_start,
        sleep: Callable[[float], None] = time.sleep,
        now: Callable[[], float] = time.time,
        max_failures: int = 5,
        video: VideoSpec | None = None,
        on_picture: Callable[[float, np.ndarray], None] | None = None,
        live_edge: bool = False,
    ) -> None:
        self.url = url
        self._start_s = floor_to_frame(start_s)
        self._max_speed = max_speed
        self._now = now
        self._probe = probe
        self._spawn = spawn
        self._spawn_edge = spawn_edge
        self._spawn_edge_video = spawn_edge_video
        self._edge_start = edge_start
        self._sleep = sleep
        self._max_failures = max_failures
        self._stopped = False
        self.first_t = self._start_s
        self.broadcast_start: float | None = None
        # What the first lookup said about the video; None until the URL has been looked up.
        self.media: Media | None = None
        self.duration_s: float | None = None
        # A lookup made by inspect() and not yet used by a read.
        self._inspected: Probe | None = None
        self._live_edge = live_edge
        # Unix seconds at which the first sample of a live-edge read arrived; None for any other read.
        self.first_sample_at: float | None = None
        self._video = video if on_picture is not None else None
        self._on_picture = on_picture
        # Every read starts at the top; a picture at or before this one was already handed on.
        self._last_picture_t = -1.0
        # When the last picture came, by the wall clock: a recording's video read that stops making progress is ended.
        self._last_picture_at = 0.0
        # An edge read's place on two clocks: the broadcast time its audio starts at, and the stream time that is.
        self._edge_origin: tuple[float | None, float] | None = None
        self._edge_thread: threading.Thread | None = None
        self._edge_proc: subprocess.Popen | None = None
        self._edge_over = threading.Event()

    def describe(self) -> dict[str, str]:
        return {"url": self.url}

    def inspect(self) -> Probe:
        """What the URL is, before any of it is read. The read that follows starts from this same lookup."""
        self._inspected = self._look_up()
        return self._inspected

    def _look_up(self) -> Probe:
        info, self._inspected = self._inspected, None
        if info is None:
            info = self._probe(self.url)
        if self.media is None:
            self.media, self.duration_s = info.media, info.duration_s
        return info

    def _picture(self, t: float, rgb: np.ndarray) -> None:
        self._last_picture_at = time.monotonic()
        # Every read starts at the top: a picture before where this session starts, or already handed on, is skipped.
        if t < self.first_t or t <= self._last_picture_t or self._on_picture is None:
            return
        self._last_picture_t = t
        self._on_picture(t, rgb)

    def _watch(self, proc) -> threading.Thread | None:
        """Drains the read's frames on a thread, so a full video pipe never stalls the audio."""
        stream = getattr(proc, "video", None)
        if stream is None or self._video is None:
            return None
        spec = self._video

        def run() -> None:
            try:
                read_pictures(stream, spec, self._picture)
            except Exception as error:  # pictures are a bonus; the audio read goes on without them
                log.warning("caption frames stopped: %s", error)
            finally:
                stream.close()

        thread = threading.Thread(target=run, daemon=True, name="caption-frames")
        thread.start()
        return thread

    def stop(self) -> None:
        self._stopped = True

    def _finish_video(self, proc, watcher: threading.Thread, keep: bool) -> None:
        """
        Ends the read's video. A recording read to its end lets its video catch up first (it can run behind while crops
        are read), as long as pictures keep coming; a live read's video ends with its audio, which reconnects.
        """
        if keep:
            self._last_picture_at = time.monotonic()
            while watcher.is_alive() and not self._stopped and time.monotonic() - self._last_picture_at < VIDEO_STALL_S:
                watcher.join(timeout=0.5)
        proc.end_video()
        watcher.join(timeout=10)

    def _edge_video(self, spec: VideoSpec) -> None:
        """
        Caption frames beside an edge read, on a thread, for as long as the audio is read. The video is its own read of
        the stream, begun later than the audio's, so each picture's stream time is the audio's at the same broadcast time.
        """
        failures = 0
        while not self._edge_over.is_set() and failures < self._max_failures:
            pictures = 0
            try:
                origin = self._edge_origin
                start, proc = self._spawn_edge_video(self.url, spec)
                self._edge_proc = proc
                if self._edge_over.is_set():
                    return
                if start is None or origin is None or origin[0] is None:
                    log.warning("the live manifest gives no times; no captions for this read")
                    return
                base = origin[1] + (start - origin[0])

                def emit(t: float, rgb: np.ndarray) -> None:
                    nonlocal pictures
                    pictures += 1
                    self._picture(round(base + t, 3), rgb)

                read_pictures(proc.stdout, spec, emit)
            except BlockedError as error:
                log.warning("YouTube refused the caption video lookup; next try in %.0f min: %s", BLOCKED_WAIT_S / 60, error)
                self._edge_over.wait(BLOCKED_WAIT_S)
                continue
            except Exception as error:  # pictures are a bonus; the audio read goes on without them
                log.warning("caption frames stopped: %s", error)
            finally:
                if self._edge_proc is not None:
                    _end(self._edge_proc)
                    self._edge_proc = None
            # A read that gave pictures and then ended (its manifest expires after some hours) is simply read again.
            failures = 0 if pictures else failures + 1
            if not self._edge_over.is_set():
                self._sleep(2.0)
        if failures >= self._max_failures:
            log.warning("no caption frames after %d attempts; captions off for this session", failures)

    def _end_edge_video(self) -> None:
        self._edge_over.set()
        proc, thread = self._edge_proc, self._edge_thread
        if proc is not None:
            try:
                proc.kill()
            except Exception as error:
                log.warning("video read did not end cleanly: %s", error)
        if thread is not None:
            thread.join(timeout=10)

    def frames(self) -> Iterator[bytes]:
        try:
            yield from self._frames()
        finally:
            self._end_edge_video()

    def _frames(self) -> Iterator[bytes]:
        # Frames of the stream already passed: the start offset counts, so a reconnect skips to the same place.
        delivered = round(self._start_s / FRAME_S)
        # Frames this source has yielded (not skipped), and when the first went out, for pacing.
        yielded = 0
        paced_from: float | None = None
        failures = 0
        was_live = False
        # Until a from-the-start read yields nothing (a stream with rewind turned off), a live stream is read from its start.
        from_start = not self._live_edge
        empty_starts = 0
        while not self._stopped:
            try:
                info = self._look_up()
            except BlockedError:
                # A refused lookup is never repeated here: whoever started the session decides when to ask again.
                raise
            except SourceError:
                # A transient yt-dlp failure must not end a live session; it counts like an empty connection.
                failures += 1
                if failures >= self._max_failures:
                    raise
                self._sleep(2.0)
                continue
            # The broadcast is over. What YouTube serves now is its recording, and reading that would say it all again.
            if was_live and not info.live:
                return
            # A live-edge session follows a broadcast as it happens; a URL that is not live is never read from its top.
            if self._live_edge and not info.live:
                if yielded == 0:
                    raise SourceError("not live")
                return
            was_live = info.live
            if info.live and not self._live_edge:
                self.broadcast_start = info.started_at
            elif info.duration_s is not None and self._start_s >= info.duration_s:
                return
            # Every read but one at the live edge begins at the top, so what was already delivered is read past, by count.
            at_edge = info.live and not from_start
            skip = 0 if at_edge else delivered
            with_video = self._video if not at_edge else None
            if at_edge and self._video is not None:
                # A live-edge session fills every reconnect gap, so its first read's place holds for all of them.
                if self._edge_origin is None or not self._live_edge:
                    self._edge_origin = (self._edge_start(info.media_url), delivered * FRAME_S)
                if self._edge_thread is None:
                    self._edge_thread = threading.Thread(target=self._edge_video, args=(self._video,), daemon=True, name="caption-frames")
                    self._edge_thread.start()
            proc = self._spawn_edge(info.media_url) if at_edge else self._spawn(self.url, info.live, with_video)
            watcher = self._watch(proc) if with_video is not None else None
            got = 0
            seen = 0
            finished = False
            gap_checked = False
            # Frames at the start of a reconnect that repeat audio already delivered; dropped, never counted.
            trim = 0
            try:
                for frame in read_frames(proc.stdout):
                    seen += 1
                    if skip > 0:
                        skip -= 1
                        # Reading past an hour of delivered audio takes a while; a stop must not wait for it.
                        if self._stopped:
                            return
                        continue
                    if self._live_edge and at_edge and not gap_checked:
                        gap_checked = True
                        # Every edge read starts the same distance behind the live edge, so on a reconnect (never on the
                        # first read, whose burst of buffered audio is real) the frames delivered so far must span exactly
                        # the wall time since the first sample. Short of it, audio was lost between the reads and the gap
                        # is filled with silence; past it, the new read repeats audio already delivered and that much of
                        # it is dropped. Stream time is a count of frames delivered, so both keep timestamps true.
                        if self.first_sample_at is not None:
                            behind = self._now() - (self.first_sample_at + yielded * FRAME_S)
                            if behind < 0:
                                trim = round(-behind / FRAME_S)
                            for _ in range(int(behind // FRAME_S) if behind > 0 else 0):
                                if self._stopped:
                                    return
                                delivered += 1
                                yielded += 1
                                yield bytes(FRAME_BYTES)
                    if trim > 0:
                        trim -= 1
                        if self._stopped:
                            return
                        continue
                    got += 1
                    delivered += 1
                    if self._max_speed:
                        if paced_from is None:
                            paced_from = self._now()
                        wait = paced_from + yielded * FRAME_S / self._max_speed - self._now()
                        if wait < -PACE_CREDIT_S:
                            # Behind by more than the credit (a stall): move the origin so at most that much is left.
                            paced_from += -wait - PACE_CREDIT_S
                        elif wait > 0:
                            self._sleep(wait)
                    if self._live_edge and at_edge and self.first_sample_at is None:
                        self.first_sample_at = self._now()
                    yielded += 1
                    yield frame
                    if self._stopped:
                        return
                finished = True
            finally:
                code = _exit_code(proc) if finished else _end(proc)
                if watcher is not None:
                    self._finish_video(proc, watcher, keep=finished and code == 0 and not info.live)
            if not info.live:
                short = info.duration_s is not None and delivered * FRAME_S < info.duration_s - END_SLACK_S
                # Read to its end, or read again and found nothing new: the recording is over. Anything else was cut off.
                if code == 0 and (not short or got == 0):
                    return
            elif from_start and yielded == 0:
                empty_starts = empty_starts + 1 if seen == 0 else 0
            switched = False
            if info.live and from_start and yielded == 0 and empty_starts >= NO_REWIND_AFTER:
                from_start = False
                switched = True
                # Rewind is off: the stream is joined at its edge, where its own clock says it has got to.
                if info.started_at is not None:
                    self.first_t = floor_to_frame(self._now() - info.started_at)
                    delivered = round(self.first_t / FRAME_S)
            # The empty reads that showed rewind is off are not failures of the edge read that follows.
            failures = 0 if got or switched else failures + 1
            if failures >= self._max_failures:
                raise SourceError(f"no audio from {self.url} after {failures} attempts")
            self._sleep(2.0)


class FileSource:
    """A recording, paced at `speed` times real time. 0 means as fast as possible."""

    def __init__(
        self,
        path: str,
        speed: float = 1.0,
        spawn: Callable[[str, float], subprocess.Popen] = ffmpeg_pcm,
        sleep: Callable[[float], None] = time.sleep,
        start_s: float = 0.0,
    ) -> None:
        self.path = path
        self.speed = speed
        self._spawn = spawn
        self._sleep = sleep
        self._stopped = False
        self._start_s = floor_to_frame(start_s)
        self.first_t = self._start_s
        self.broadcast_start: float | None = None

    def describe(self) -> dict[str, str]:
        return {"file": self.path}

    def stop(self) -> None:
        self._stopped = True

    def frames(self) -> Iterator[bytes]:
        proc = self._spawn(self.path, self._start_s)
        pause = FRAME_S / self.speed if self.speed > 0 else 0.0
        try:
            for frame in read_frames(proc.stdout):
                yield frame
                if self._stopped:
                    return
                if pause:
                    self._sleep(pause)
        finally:
            _end(proc)
