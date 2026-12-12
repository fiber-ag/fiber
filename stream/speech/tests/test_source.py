import io
import itertools

import pytest

from speech.clock import FRAME_SAMPLES
from speech.events import Region
from speech.source import BlockedError, FRAME_BYTES, FRAME_S, FileSource, Probe, SourceError, VideoSpec, YoutubeSource, edge_start_of, lookup_error, read_frames


class FakeProc:
    def __init__(self, data: bytes, code: int = 0, pictures: int | None = None) -> None:
        self.stdout = io.BytesIO(data)
        # A read with video: `pictures` frames of the tiny SPEC below on the second output.
        self.video = None if pictures is None else io.BytesIO(bytes(SPEC.width * SPEC.height * 3 * pictures))
        self.killed = False
        self.code = code

    def end_video(self):
        pass

    def wait(self, timeout=None):
        return self.code

    def kill(self):
        self.killed = True


def test_read_frames_yields_whole_frames_and_drops_the_tail():
    data = b"\x01\x00" * (FRAME_SAMPLES * 2 + 10)
    frames = list(read_frames(io.BytesIO(data)))
    assert len(frames) == 2
    assert all(len(f) == FRAME_BYTES for f in frames)


def test_file_source_paces_by_speed():
    sleeps: list[float] = []
    proc = FakeProc(b"\x00" * FRAME_BYTES * 3)
    source = FileSource("x.wav", speed=2.0, spawn=lambda path, start_s: proc, sleep=sleeps.append)
    assert len(list(source.frames())) == 3
    assert sleeps == pytest.approx([0.25, 0.25, 0.25])


def test_file_source_speed_zero_never_sleeps():
    sleeps: list[float] = []
    proc = FakeProc(b"\x00" * FRAME_BYTES * 2)
    source = FileSource("x.wav", speed=0, spawn=lambda path, start_s: proc, sleep=sleeps.append)
    list(source.frames())
    assert sleeps == []


FRAME = b"\x00" * FRAME_BYTES
RECORDING = Probe(live=False, duration_s=None, media_url="media")
LIVE = Probe(live=True, duration_s=None, media_url="edge")


SPEC = VideoSpec(every_s=1.0, region=Region(), width=2, height=2)


def youtube(probes, video=None, on_picture=None, **spawns):
    """A source whose probe answers from a list (the last answer repeats) and records what it was asked to open."""
    opened: list[tuple] = []
    answers = list(probes)

    def probe(url: str) -> Probe:
        answer = answers.pop(0) if len(answers) > 1 else answers[0]
        if isinstance(answer, Exception):
            raise answer
        return answer

    def opener(kind):
        def spawn(*args):
            opened.append((kind, *args))
            return spawns[kind].pop(0)

        return spawn

    def spawn(url: str, live: bool, video=None):
        return opener("live" if live else "recording")(url, *([video] if video is not None else []))

    source = YoutubeSource(
        "https://yt/v", probe=probe, spawn=spawn, spawn_edge=opener("edge"), sleep=lambda s: None, max_failures=3,
        video=video, on_picture=on_picture,
    )
    return source, opened


def test_a_recording_is_read_once_and_the_source_ends_with_it():
    source, opened = youtube([RECORDING], recording=[FakeProc(FRAME * 3)])
    assert len(list(source.frames())) == 3
    # Read from the top, and never opened a second time: a recording that is over is not read again.
    assert opened == [("recording", "https://yt/v")]


def test_a_recording_cut_off_midway_is_read_again_past_what_was_delivered():
    # A download that failed, and one that ended cleanly well short of the known length, are both a cut, not the end.
    marked = b"\x01" * FRAME_BYTES
    source, opened = youtube(
        [Probe(live=False, duration_s=5 * FRAME_S + 60, media_url="media")],
        recording=[FakeProc(FRAME * 2, code=1), FakeProc(FRAME * 2 + marked), FakeProc(FRAME * 3 + marked * 2), FakeProc(FRAME * 5)],
    )
    frames = list(source.frames())
    # Each read starts at the top; only what is new comes out, and a read with nothing new is the end.
    assert frames == [FRAME, FRAME, marked, marked, marked]
    assert len(opened) == 4


def test_a_live_stream_is_read_from_its_start_and_ends_when_the_broadcast_does():
    # The second answer is what YouTube says once the stream is over: its recording, which must not be read.
    source, opened = youtube([LIVE, RECORDING], live=[FakeProc(FRAME * 4)])
    assert len(list(source.frames())) == 4
    assert opened == [("live", "https://yt/v")]


def test_a_live_stream_that_drops_reconnects_from_the_start_and_skips_what_it_already_delivered():
    first = FRAME * 2
    again = FRAME * 2 + b"\x01" * FRAME_BYTES * 2
    source, opened = youtube([LIVE, LIVE, RECORDING], live=[FakeProc(first), FakeProc(again)])
    frames = list(source.frames())
    assert len(frames) == 4
    # The two frames already delivered are read past; only the new ones come out.
    assert frames[2:] == [b"\x01" * FRAME_BYTES] * 2
    assert [kind for kind, *_ in opened] == ["live", "live"]


def test_a_live_stream_with_no_rewind_falls_back_to_its_live_edge():
    source, opened = youtube([LIVE, LIVE, LIVE, LIVE, RECORDING], live=[FakeProc(b"")] * 3, edge=[FakeProc(FRAME * 2)])
    assert len(list(source.frames())) == 2
    assert opened == [("live", "https://yt/v")] * 3 + [("edge", "edge")]


def test_youtube_source_stops_when_told_and_names_its_url():
    source, _ = youtube([LIVE], live=[FakeProc(FRAME * 10)])
    frames = []
    for frame in source.frames():
        frames.append(frame)
        if len(frames) == 3:
            source.stop()
    assert len(frames) == 3
    assert source.describe() == {"url": "https://yt/v"}
    assert FileSource("f.wav").describe() == {"file": "f.wav"}


def test_youtube_source_retries_a_failed_probe_and_gives_up_after_consecutive_failures():
    source, _ = youtube([SourceError("yt-dlp failed"), RECORDING], recording=[FakeProc(FRAME * 2)])
    assert len(list(source.frames())) == 2
    failing, _ = youtube([SourceError("yt-dlp failed")])
    with pytest.raises(SourceError):
        list(failing.frames())
    silent, _ = youtube([LIVE], live=[FakeProc(b"") for _ in range(3)], edge=[FakeProc(b""), FakeProc(b""), FakeProc(b"")])
    with pytest.raises(SourceError):
        list(silent.frames())


def test_raw_pcm_spawn_names_the_input_format(monkeypatch):
    seen = {}

    def fake_popen(cmd, **kwargs):
        seen["cmd"] = cmd
        return FakeProc(b"")

    monkeypatch.setattr("speech.source.subprocess.Popen", fake_popen)
    from speech.source import ffmpeg_raw_pcm

    ffmpeg_raw_pcm("/data/s1/audio.raw")
    cmd = seen["cmd"]
    # The format flags must come before -i: they describe the input, which has no header to probe.
    assert cmd[cmd.index("-i") - 6 : cmd.index("-i")] == ["-f", "s16le", "-ar", "16000", "-ac", "1"]
    assert cmd[cmd.index("-i") + 1] == "/data/s1/audio.raw"


def numbered(n):
    """A spawn whose process yields n frames, frame i being the byte i repeated."""
    return lambda *args: FakeProc(b"".join(bytes([i]) * FRAME_BYTES for i in range(n)))


def numbered_frame(i):
    return bytes([i]) * FRAME_BYTES


def timed_source(start_s=0.0, probe=RECORDING, now=lambda: 0.0, **kwargs):
    return YoutubeSource("u", start_s=start_s, probe=lambda url: probe, sleep=lambda s: None, now=now, **kwargs)


def test_recording_skips_to_start_and_reports_it():
    s = timed_source(2.0, Probe(live=False, duration_s=5.0, media_url="m"), spawn=numbered(10))
    out = list(s.frames())
    assert s.first_t == 2.0 and out[0] == numbered_frame(4) and len(out) == 6


def test_start_is_rounded_down_to_a_frame():
    s = timed_source(2.3, Probe(live=False, duration_s=5.0, media_url="m"), spawn=numbered(10))
    out = list(s.frames())
    assert s.first_t == 2.0 and out[0] == numbered_frame(4)


def test_start_past_the_end_of_a_recording_yields_nothing_and_never_spawns():
    def boom(*args):
        raise AssertionError("spawned")

    s = timed_source(60.0, Probe(live=False, duration_s=5.0, media_url="m"), spawn=boom)
    assert list(s.frames()) == []


def test_live_edge_start_is_on_the_broadcast_clock():
    s = timed_source(
        100.0, Probe(live=True, duration_s=None, media_url="e", started_at=1000.0),
        spawn=numbered(0), spawn_edge=numbered(3), now=lambda: 1400.2,
    )
    next(s.frames())
    assert s.first_t == 400.0 and s.broadcast_start == 1000.0


def test_live_edge_with_unknown_broadcast_start_uses_start_s():
    s = timed_source(100.3, LIVE, spawn=numbered(0), spawn_edge=numbered(3))
    next(s.frames())
    assert s.first_t == 100.0 and s.broadcast_start is None


def test_live_from_start_skips_and_reports_start():
    s = timed_source(1.0, Probe(live=True, duration_s=None, media_url="e", started_at=1000.0), spawn=numbered(5))
    gen = s.frames()
    assert next(gen) == numbered_frame(2)
    assert s.first_t == 1.0 and s.broadcast_start == 1000.0


def test_max_speed_paces_delivered_frames():
    slept: list[float] = []
    clock = {"t": 50.0}

    def sleep(x):
        slept.append(x)
        clock["t"] += x

    s = YoutubeSource(
        "u", max_speed=2.0, probe=lambda url: Probe(live=False, duration_s=3.0, media_url="m"),
        spawn=numbered(6), sleep=sleep, now=lambda: clock["t"],
    )
    list(s.frames())
    assert sum(slept) >= 1.25 - 0.01


def test_max_speed_does_not_pace_skipped_frames():
    slept: list[float] = []
    s = YoutubeSource(
        "u", start_s=2.0, max_speed=2.0, probe=lambda url: Probe(live=False, duration_s=5.0, media_url="m"),
        spawn=numbered(10), sleep=slept.append, now=lambda: 0.0,
    )
    list(s.frames())
    # The clock never moves: frame k waits for slot k*0.25, k=1..5 (skipped frames take no slot).
    assert slept == pytest.approx([0.25 * k for k in range(1, 6)])


def test_raw_recording_starts_at_offset():
    from speech.source import ffmpeg_pcm_args, ffmpeg_raw_pcm_args

    args = ffmpeg_raw_pcm_args("x", 30.0)
    assert args[args.index("-ss") + 1] == "30.0" and args.index("-ss") < args.index("-i")
    assert "-ss" not in ffmpeg_raw_pcm_args("x")
    args = ffmpeg_pcm_args("u", 4.5)
    assert args[args.index("-ss") + 1] == "4.5" and args.index("-ss") < args.index("-i")
    assert "-ss" not in ffmpeg_pcm_args("u")


def test_file_source_passes_its_start_to_spawn():
    seen = []
    source = FileSource("x", speed=0, start_s=3.0, spawn=lambda path, start_s: seen.append(start_s) or FakeProc(b""), sleep=lambda s: None)
    list(source.frames())
    assert seen == [3.0] and source.first_t == 3.0


def probed(monkeypatch, info, code=0, err=""):
    import json
    import subprocess as sp

    from speech.source import probe_youtube

    out = info if isinstance(info, str) else json.dumps(info)
    monkeypatch.setattr("speech.source.subprocess.run", lambda *a, **k: sp.CompletedProcess(a, code, out, err))
    return probe_youtube("u")


def test_probe_reads_the_release_timestamp(monkeypatch):
    live = {"live_status": "is_live", "url": "http://m", "duration": None}
    assert probed(monkeypatch, {**live, "release_timestamp": 1700000000}).started_at == 1700000000.0
    assert probed(monkeypatch, live).started_at is None
    assert probed(monkeypatch, live).live is True
    recording = probed(monkeypatch, {"live_status": "not_live", "url": "http://m", "duration": 30, "id": "abc", "title": "T"})
    assert (recording.live, recording.duration_s, recording.media_url, recording.video_id, recording.title) == (False, 30.0, "http://m", "abc", "T")
    # A format that is two files lists them; the first is the one read.
    assert probed(monkeypatch, {"live_status": "not_live", "requested_formats": [{"url": "http://a"}, {"url": "http://b"}]}).media_url == "http://a"
    for nothing in ({"live_status": "is_live"}, "not json", "null"):
        with pytest.raises(SourceError):
            probed(monkeypatch, nothing)
    with pytest.raises(BlockedError):
        probed(monkeypatch, "", code=1, err="ERROR: Sign in to confirm you’re not a bot")


def test_probe_reads_media(monkeypatch):
    from speech.events import Chapter, Media

    info = {
        "live_status": "was_live", "url": "http://m", "duration": 1800.4, "id": "abc123DEF_-", "title": "Fed chair interview",
        "channel": "Bloomberg Television", "channel_id": "UCx", "description": "00:10 - Jay Powell, Fed",
        "chapters": [{"start_time": 0.0, "title": "Intro", "end_time": 10.0}, {"start_time": 10, "title": "Jay Powell, Fed", "end_time": 1800.0}, {"title": "no time"}],
        "tags": ["fed", "rates", 7], "timestamp": 1700003600, "release_timestamp": 1700000000, "upload_date": "20231115",
    }
    assert probed(monkeypatch, info).media == Media(
        title="Fed chair interview", channel="Bloomberg Television", channel_id="UCx", description="00:10 - Jay Powell, Fed",
        chapters=[Chapter(t0=0.0, title="Intro"), Chapter(t0=10.0, title="Jay Powell, Fed")], tags=["fed", "rates"],
        # When the broadcast went out, where YouTube says; else when it was uploaded.
        published_at="2023-11-14T22:13:20+00:00", duration_s=1800.4,
    )
    uploaded = probed(monkeypatch, {"live_status": "not_live", "url": "http://m", "timestamp": 1700003600}).media
    assert uploaded.published_at == "2023-11-14T23:13:20+00:00"
    dated = probed(monkeypatch, {"live_status": "not_live", "url": "http://m", "upload_date": "20231115"}).media
    assert dated.published_at == "2023-11-15T00:00:00+00:00"
    bare = probed(monkeypatch, {"live_status": "not_live", "url": "http://m"}).media
    assert bare == Media() and bare.chapters == [] and bare.tags == [] and bare.published_at is None


def test_a_source_inspected_first_is_read_with_that_lookup_and_knows_its_media():
    from speech.events import Media

    media = Media(title="T")
    asked = []

    def probe(url):
        asked.append(url)
        return Probe(live=False, duration_s=1.5, media_url="m", media=media)

    source = YoutubeSource("u", probe=probe, spawn=lambda url, live, video=None: FakeProc(FRAME * 3), sleep=lambda s: None)
    assert source.media is None
    assert source.inspect().duration_s == 1.5 and source.media == media and source.duration_s == 1.5
    assert len(list(source.frames())) == 3
    assert asked == ["u"], "the lookup made to inspect it is the one it is read with"


def test_a_resume_leg_whose_first_from_start_read_fails_once_still_rewinds():
    # One empty read is a transient failure, not a stream without rewind: the next read from the start catches up.
    source, opened = youtube([LIVE, LIVE, RECORDING], live=[FakeProc(b"", code=1), FakeProc(FRAME * 3)])
    assert len(list(source.frames())) == 3
    assert [kind for kind, *_ in opened] == ["live", "live"]


def test_a_live_stream_falls_back_to_its_edge_only_after_three_empty_reads_from_the_start():
    source, opened = youtube(
        [LIVE, LIVE, LIVE, LIVE, RECORDING],
        live=[FakeProc(b""), FakeProc(b"", code=1), FakeProc(b"")],
        edge=[FakeProc(FRAME * 2)],
    )
    assert len(list(source.frames())) == 2
    assert [kind for kind, *_ in opened] == ["live", "live", "live", "edge"]


class CountingStream:
    """A process output of `n` frames that counts its reads and calls `on_read(count)` after each."""

    def __init__(self, n, on_read):
        self.left = n
        self.reads = 0
        self.on_read = on_read

    def read(self, size):
        self.reads += 1
        self.on_read(self.reads)
        if self.left == 0:
            return b""
        self.left -= 1
        return FRAME


def test_a_stop_while_reading_past_delivered_audio_returns_at_once():
    holder = {}
    stream = CountingStream(1000, lambda reads: reads == 3 and holder["source"].stop())
    proc = FakeProc(b"")
    proc.stdout = stream
    source = YoutubeSource(
        "u", start_s=1000 * FRAME_S, probe=lambda url: LIVE, spawn=lambda url, live, video=None: proc, sleep=lambda s: None, now=lambda: 0.0,
    )
    holder["source"] = source
    assert list(source.frames()) == []
    assert stream.reads <= 4


def test_after_a_stall_the_pacing_allows_at_most_a_second_of_burst():
    slept: list[float] = []
    clock = {"t": 50.0}

    def sleep(x):
        slept.append(x)
        clock["t"] += x

    s = YoutubeSource(
        "u", max_speed=2.0, probe=lambda url: Probe(live=False, duration_s=10.0, media_url="m"),
        spawn=numbered(20), sleep=sleep, now=lambda: clock["t"],
    )
    gen = s.frames()
    for _ in range(3):
        next(gen)
    clock["t"] += 10.0  # the consumer stalled
    before = sum(slept)
    rest = list(gen)
    assert len(rest) == 17
    # 17 frames at 0.25 s each, less at most one second of credit (and the slot that lands exactly on time).
    assert sum(slept) - before >= 17 * 0.25 - 1.25 - 0.01


def test_pictures_from_a_read_again_from_the_top_are_handed_on_once():
    seen: list[float] = []
    source, _ = youtube(
        [Probe(live=False, duration_s=5 * FRAME_S + 60, media_url="media")],
        video=SPEC,
        on_picture=lambda t, rgb: seen.append(t),
        recording=[FakeProc(FRAME * 2, code=1, pictures=3), FakeProc(FRAME * 3, pictures=5), FakeProc(FRAME * 3, pictures=5)],
    )
    list(source.frames())
    assert seen == [0.0, 1.0, 2.0, 3.0, 4.0]



class BrokenVideo:
    def read(self, n):
        raise OSError("video pipe broke")

    def close(self):
        pass


def test_a_video_read_that_breaks_leaves_the_audio_running():
    broken = FakeProc(FRAME * 4)
    broken.video = BrokenVideo()
    source, _ = youtube([RECORDING], video=SPEC, on_picture=lambda t, rgb: None, recording=[broken])
    assert len(list(source.frames())) == 4


def test_a_resumed_read_hands_on_no_picture_from_before_its_start():
    seen: list[float] = []
    source, _ = youtube(
        [RECORDING], video=SPEC, on_picture=lambda t, rgb: seen.append(t), recording=[FakeProc(FRAME * 8, pictures=4)],
    )
    source._start_s = source.first_t = 2.0  # as a resume at 2 s sets them
    list(source.frames())
    assert seen == [2.0, 3.0]


def test_live_edge_never_reads_from_the_start():
    def boom(*args):
        raise AssertionError("read from the start")

    source = timed_source(0.0, LIVE, spawn=boom, spawn_edge=numbered(3), live_edge=True)
    # The fake probe says live for ever, so only a bounded number of frames is taken, then the source is stopped.
    taken = list(itertools.islice(source.frames(), 3))
    source.stop()
    assert taken == [numbered_frame(0), numbered_frame(1), numbered_frame(2)]
    assert source.first_t == 0.0 and source.broadcast_start is None


def test_live_edge_started_at_is_first_sample_wall_time():
    source = timed_source(0.0, LIVE, spawn_edge=numbered(2), now=lambda: 1_800_000_000.0, live_edge=True)
    assert source.first_sample_at is None
    next(source.frames())
    assert source.first_sample_at == 1_800_000_000.0


def test_a_live_edge_read_of_a_url_that_is_not_live_raises_and_never_spawns_a_from_start_read():
    # A broadcast that just ended serves its recording: a live-edge session must not read it from the top.
    spawned = []

    def from_start(*args):
        spawned.append(args)
        return FakeProc(FRAME * 3)

    source = timed_source(0.0, RECORDING, spawn=from_start, live_edge=True)
    with pytest.raises(SourceError, match="not live"):
        list(itertools.islice(source.frames(), 10))
    assert spawned == []
    assert source.first_sample_at is None


def test_a_live_edge_read_ends_when_a_later_probe_says_not_live():
    # Live, two frames at the edge, the read drops, and the next probe says the broadcast is over: the source ends
    # normally, and its recording is never read from the start.
    spawned = []
    answers = [LIVE, Probe(live=False, duration_s=3600.0, media_url="media")]

    def from_start(*args):
        spawned.append(args)
        return FakeProc(FRAME * 3)

    edges = [FakeProc(FRAME * 2)]
    source = YoutubeSource(
        "u", probe=lambda url: answers.pop(0) if len(answers) > 1 else answers[0], spawn=from_start,
        spawn_edge=lambda url: edges.pop(0), sleep=lambda s: None, now=lambda: 1000.0, live_edge=True,
    )
    assert list(itertools.islice(source.frames(), 10)) == [FRAME, FRAME]
    assert spawned == []


def edge_reads(reads, opens_at, **kwargs):
    """A live-edge source over finite reads; the wall clock is set to opens_at[i] when read i is opened."""
    clock = {"t": 0.0}
    opened = []
    procs = list(reads)

    def spawn(*args):
        raise AssertionError("read from the start")

    def spawn_edge(url):
        clock["t"] = opens_at[len(opened)]
        opened.append(url)
        return procs.pop(0)

    answers = [LIVE] * len(reads) + [RECORDING]
    source = YoutubeSource(
        "u", probe=lambda url: answers.pop(0), spawn=spawn, spawn_edge=spawn_edge, sleep=lambda s: None,
        now=lambda: clock["t"], live_edge=True, **kwargs,
    )
    return source, opened


REAL = b"\x01" * FRAME_BYTES
SILENCE = bytes(FRAME_BYTES)


def test_live_edge_reconnects_at_the_edge():
    # The second read opens 1 s (two frames) after the first stopped delivering: the clock continues from the four
    # frames delivered, so two silent frames stand in for the gap and the second read's frames follow at 2 s.
    source, opened = edge_reads([FakeProc(FRAME * 2), FakeProc(REAL * 2)], [1000.0, 1002.0])
    frames = list(source.frames())
    assert frames == [FRAME, FRAME, SILENCE, SILENCE, REAL, REAL]
    assert opened == ["edge", "edge"] and source.first_t == 0.0


def test_live_edge_fills_a_reconnect_gap_with_silence():
    # 5 s of wall time pass between the first read's 2 frames (1 s) and the second read's start.
    source, _ = edge_reads([FakeProc(FRAME * 2), FakeProc(REAL * 2)], [1000.0, 1006.0])
    frames = list(source.frames())
    assert frames == [FRAME, FRAME] + [SILENCE] * 10 + [REAL, REAL]
    # The first real frame of the second read sits at stream time 6.0, its wall time minus first_sample_at.
    assert frames.index(REAL) * FRAME_S == 1006.0 - source.first_sample_at


def test_live_edge_without_a_gap_adds_no_silence():
    source, _ = edge_reads([FakeProc(FRAME * 2), FakeProc(REAL * 2)], [1000.0, 1001.0])
    assert list(source.frames()) == [FRAME, FRAME, REAL, REAL]


def test_a_quick_reconnect_drops_the_overlapping_frames():
    # The first read delivers 4 frames (2 s) and the second opens at the same wall time: its read starts behind the
    # edge, so its first 4 frames repeat audio already delivered. They are dropped, not delivered again.
    source, _ = edge_reads([FakeProc(FRAME * 4), FakeProc(FRAME * 4 + REAL * 2)], [1000.0, 1000.0])
    frames = list(itertools.islice(source.frames(), 20))
    assert frames == [FRAME] * 4 + [REAL, REAL]


def test_a_partly_overlapping_reconnect_drops_only_the_overlap():
    # 4 frames (2 s) delivered, the second read opens 1 s later: 1 s (2 frames) of it overlaps.
    source, _ = edge_reads([FakeProc(FRAME * 4), FakeProc(FRAME * 2 + REAL * 2)], [1000.0, 1001.0])
    assert list(itertools.islice(source.frames(), 20)) == [FRAME] * 4 + [REAL, REAL]


def test_a_slow_reconnect_pads():
    # 2 frames (1 s) delivered, the second read opens 3 s after the first: 2 s (4 frames) of silence fill the gap.
    source, _ = edge_reads([FakeProc(FRAME * 2), FakeProc(REAL * 2)], [1000.0, 1003.0])
    assert list(itertools.islice(source.frames(), 20)) == [FRAME, FRAME] + [SILENCE] * 4 + [REAL, REAL]


def test_the_first_read_is_never_trimmed():
    # The first read of a session bursts the audio buffered behind the edge: here 40 frames (20 s) arrive while the
    # wall clock stands still. All of them are delivered; only a reconnect is adjusted.
    source, _ = edge_reads([FakeProc(REAL * 40)], [1000.0])
    assert list(itertools.islice(source.frames(), 100)) == [REAL] * 40


def test_default_path_never_adds_silence():
    # A from-the-start read that drops and reconnects, with the wall clock jumping far ahead between reads.
    clock = {"t": 0.0}

    def spawn(url, live, video=None):
        clock["t"] += 100.0
        return reads.pop(0)

    reads = [FakeProc(FRAME * 2), FakeProc(FRAME * 2 + REAL * 2)]
    answers = [LIVE, LIVE, RECORDING]
    source = YoutubeSource("u", probe=lambda url: answers.pop(0), spawn=spawn, sleep=lambda s: None, now=lambda: clock["t"])
    assert list(source.frames()) == [FRAME, FRAME, REAL, REAL]
    assert source.first_sample_at is None


def test_probe_reads_the_video_id_and_title(monkeypatch):
    info = probed(monkeypatch, {"live_status": "is_live", "url": "http://m", "release_timestamp": 1700000000, "id": "abc123", "title": "A\ttitle"})
    assert (info.video_id, info.title) == ("abc123", "A\ttitle")


MANIFEST = """#EXTM3U
#EXT-X-TARGETDURATION:5
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-PROGRAM-DATE-TIME:2026-12-11T05:00:00.000+00:00
#EXTINF:5.0,
a.ts
#EXTINF:5.0,
b.ts
#EXTINF:4.0,
c.ts
#EXTINF:5.0,
d.ts
#EXTINF:5.0,
e.ts
"""


def test_a_live_manifest_says_when_ffmpeg_starts_reading_it():
    first = 1796965200.0  # 2026-12-11T05:00:00Z
    # Three segments before the end: after a.ts and b.ts.
    assert edge_start_of(MANIFEST) == first + 10.0
    assert edge_start_of("#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:2026-12-11T05:00:00Z\n#EXTINF:5.0,\na.ts\n") == first
    assert edge_start_of("#EXTM3U\n#EXTINF:5.0,\na.ts\n") is None


def edge_source(seen, video_reads, audio_start=1000.0, **kwargs):
    """A live-edge source with captions on whose video reads come from a list; when the list is empty the read fails."""

    def spawn_edge_video(url, spec):
        return video_reads.pop(0)

    return timed_source(
        0.0, LIVE, spawn_edge=numbered(3), live_edge=True, video=SPEC, on_picture=lambda t, rgb: seen.append(t),
        spawn_edge_video=spawn_edge_video, edge_start=lambda url: audio_start, max_failures=2, **kwargs,
    )


def pictures(n):
    return FakeProc(bytes(SPEC.width * SPEC.height * 3 * n))


def test_a_live_edge_read_has_pictures_timed_against_its_audio():
    seen: list[float] = []
    # The video read starts 3 s of broadcast after the audio's, so its first picture is at stream time 3.
    source = edge_source(seen, [(1003.0, pictures(3))])
    frames = source.frames()
    next(frames)
    source._edge_thread.join(timeout=5)
    frames.close()
    assert seen == [3.0, 4.0, 5.0]


def test_a_live_edge_video_read_that_ends_is_read_again_and_repeats_no_picture():
    seen: list[float] = []
    source = edge_source(seen, [(1000.0, pictures(2)), (1001.0, pictures(3))])
    frames = source.frames()
    next(frames)
    source._edge_thread.join(timeout=5)
    frames.close()
    # The second read overlaps the first by one picture (stream time 1), which is not handed on twice.
    assert seen == [0.0, 1.0, 2.0, 3.0]


def test_a_live_edge_read_whose_manifest_gives_no_times_has_no_pictures_and_keeps_its_audio():
    seen: list[float] = []
    video = pictures(3)
    source = edge_source(seen, [(None, video)])
    taken = list(itertools.islice(source.frames(), 3))
    source._edge_thread.join(timeout=5)
    assert len(taken) == 3 and seen == [] and video.killed


def test_the_live_edge_video_read_ends_with_the_audio():
    seen: list[float] = []
    video = pictures(1)
    source = edge_source(seen, [(1000.0, video)])
    frames = source.frames()
    next(frames)
    frames.close()
    assert not source._edge_thread.is_alive() and video.killed

def test_a_refusal_by_youtube_is_told_apart_from_any_other_failure():
    refusal = "ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser"
    assert isinstance(lookup_error("yt-dlp failed", refusal), BlockedError)
    assert isinstance(lookup_error("yt-dlp failed", "ERROR: HTTP Error 429: Too Many Requests"), BlockedError)
    assert not isinstance(lookup_error("yt-dlp failed", "ERROR: Video unavailable"), BlockedError)


def test_a_refused_lookup_ends_the_read_at_once_and_is_not_repeated():
    asked: list[str] = []

    def probe(url):
        asked.append(url)
        raise BlockedError("refused")

    source = YoutubeSource("u", probe=probe, sleep=lambda s: None, live_edge=True)
    with pytest.raises(BlockedError):
        list(source.frames())
    assert asked == ["u"]
