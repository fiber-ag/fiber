import json
import threading
from pathlib import Path

import numpy as np

from speech.asr import FakeTranscriber
from speech.diarizer import FakeDiarizer, LocalSpeaker
from speech.events import AsrSegment, DiarTurns, Health, Media, SessionConfig, SessionEnded, SessionStarted, SpeakerNew, SpeakerVoices, StartMessage, Word
from speech.recorder import Recorder
from speech.session import run_session
from speech.source import FRAME_BYTES, FileSource, Probe

LOUD = (np.full(8000, 0.3, dtype=np.float32) * 32767).astype(np.int16).tobytes()
QUIET = b"\x00" * FRAME_BYTES


class ListSource:
    def __init__(self, frames: list[bytes], first_t: float = 0.0) -> None:
        self._frames = frames
        self.first_t = first_t
        self.broadcast_start = None
        self.stopped = False

    def frames(self):
        yield from self._frames

    def stop(self):
        self.stopped = True

    def describe(self):
        return {"file": "list"}


def ticking(step: float):
    clock = {"now": 1000.0}

    def now() -> float:
        clock["now"] += step
        return clock["now"]

    return now


def test_session_emits_started_segments_health_and_ended():
    frames = [LOUD] * 10 + [QUIET] + [LOUD] * 10 + [QUIET]  # two 5.5 s chunks
    transcriber = FakeTranscriber([[Word(w="one", t0=0.0, t1=0.5, p=1.0)], [Word(w="two", t0=0.0, t1=0.5, p=1.0)]])
    # The cutter without overlap: each chunk's word times are relative to the chunk's own start.
    plain = SessionConfig(cut_search_s=0, chunk_overlap_s=0, chunk_holdback_s=0)
    start = StartMessage(session_id="s1", file="x.wav", config=plain)
    events = list(run_session(start, ListSource(frames), transcriber, now=ticking(0.0)))
    assert isinstance(events[0], SessionStarted)
    assert events[0].session_id == "s1" and events[0].models == {"asr": "fake"} and events[0].source == {"file": "list"}
    segments = [e for e in events if isinstance(e, AsrSegment)]
    assert [s.text for s in segments] == ["one", "two"]
    assert [s.t0 for s in segments] == [0.0, 5.5]
    healths = [e for e in events if isinstance(e, Health)]
    assert len(healths) == 2 and healths[-1].t == 11.0
    assert events[-1] == SessionEnded(reason="source_ended")


def test_flush_transcribes_the_tail_on_source_end():
    transcriber = FakeTranscriber([[Word(w="tail", t0=0.0, t1=0.2, p=1.0)]])
    start = StartMessage(session_id="s1", file="x.wav")
    events = list(run_session(start, ListSource([LOUD] * 3), transcriber, now=ticking(0.0)))
    assert [e.text for e in events if isinstance(e, AsrSegment)] == ["tail"]


def test_stop_event_ends_the_session_as_stopped():
    stop = threading.Event()
    stop.set()
    start = StartMessage(session_id="s1", file="x.wav")
    source = ListSource([LOUD] * 20)
    events = list(run_session(start, source, FakeTranscriber([]), stop=stop, now=ticking(0.0)))
    assert events[-1] == SessionEnded(reason="stopped")
    assert source.stopped


def test_source_error_ends_the_session_as_error():
    class Broken(ListSource):
        def frames(self):
            raise RuntimeError("manifest gone")

    start = StartMessage(session_id="s1", file="x.wav")
    events = list(run_session(start, Broken([]), FakeTranscriber([]), now=ticking(0.0)))
    assert events[-1] == SessionEnded(reason="error", message="manifest gone")


def test_lag_is_wall_elapsed_minus_stream_time():
    frames = [LOUD] * 10 + [QUIET]
    transcriber = FakeTranscriber([[Word(w="x", t0=0.0, t1=0.5, p=1.0)]])
    start = StartMessage(session_id="s1", file="x.wav")
    # now() advances 1 s per call: started, before asr, after asr, health => elapsed 3 s at the health event
    events = list(run_session(start, ListSource(frames), transcriber, now=ticking(1.0)))
    health = next(e for e in events if isinstance(e, Health))
    assert health.gpu_ms_asr == 1000.0
    assert health.lag_s == 3.0 - 5.5


def test_recorder_writes_audio_and_events(tmp_path: Path):
    frames = [LOUD] * 10 + [QUIET]
    transcriber = FakeTranscriber([[Word(w="x", t0=0.0, t1=0.5, p=1.0)]])
    # Without overlap, so the end has no held-back second to transcribe again.
    plain = SessionConfig(cut_search_s=0, chunk_overlap_s=0, chunk_holdback_s=0)
    start = StartMessage(session_id="rec1", file="x.wav", config=plain)
    recorder = Recorder(tmp_path, "rec1")
    list(run_session(start, ListSource(frames), transcriber, recorder=recorder, now=ticking(0.0)))
    recorder.close()
    assert (tmp_path / "rec1" / "audio.raw").stat().st_size == FRAME_BYTES * 11
    lines = (tmp_path / "rec1" / "events.jsonl").read_text().splitlines()
    assert [json.loads(line)["type"] for line in lines] == ["session.started", "asr.segment", "health", "session.ended"]


def test_recorder_failure_still_ends_the_session_with_an_error(tmp_path: Path):
    class FullDisk(Recorder):
        # A full disk fails every later write, so the ended event cannot be recorded either.
        full = False

        def write_audio(self, frame: bytes) -> None:
            self.full = True
            raise OSError("disk full")

        def write_event(self, event) -> None:
            if self.full:
                raise OSError("disk full")
            super().write_event(event)

    start = StartMessage(session_id="full", file="x.wav")
    recorder = FullDisk(tmp_path, "full")
    events = list(run_session(start, ListSource([LOUD] * 3), FakeTranscriber([]), recorder=recorder, now=ticking(0.0)))
    recorder.close()
    assert events[-1] == SessionEnded(reason="error", message="disk full")


def test_closing_the_generator_early_stops_the_source():
    start = StartMessage(session_id="s1", file="x.wav")
    source = ListSource([LOUD] * 20)
    session = run_session(start, source, FakeTranscriber([]), now=ticking(0.0))
    assert isinstance(next(session), SessionStarted)
    session.close()
    assert source.stopped is True


def test_diarization_events_follow_the_frame_that_completed_the_step():
    frames = [LOUD] * 20 + [QUIET] * 2  # 11 s
    diarizer = FakeDiarizer([[LocalSpeaker("SPEAKER_00", np.array([1.0, 0.0], dtype=np.float32), [(0.0, 9.0)])]])
    transcriber = FakeTranscriber([[Word(w="hi", t0=0.0, t1=0.5, p=1.0)]])
    start = StartMessage(session_id="s1", file="x.wav")
    events = list(run_session(start, ListSource(frames), transcriber, now=ticking(0.0), diarizer=diarizer))
    assert events[0].models == {"asr": "fake", "diarization": "fake"}
    kinds = [type(e).__name__ for e in events]
    assert kinds.index("SpeakerNew") < kinds.index("DiarTurns")
    turns = next(e for e in events if isinstance(e, DiarTurns))
    assert (turns.window.t0, turns.window.t1) == (0.0, 10.0)
    assert diarizer.calls == [10.0, 11.0]  # the second is the tail window at source end


def test_diarize_false_or_no_diarizer_means_no_speaker_events():
    frames = [LOUD] * 22
    start = StartMessage(session_id="s1", file="x.wav", config=SessionConfig(diarize=False))
    diarizer = FakeDiarizer([])
    events = list(run_session(start, ListSource(frames), FakeTranscriber([]), now=ticking(0.0), diarizer=diarizer))
    assert diarizer.calls == [] and not any(isinstance(e, (DiarTurns, SpeakerNew)) for e in events)
    assert "diarization" not in events[0].models
    events = list(run_session(StartMessage(session_id="s1", file="x.wav"), ListSource(frames), FakeTranscriber([]), now=ticking(0.0)))
    assert not any(isinstance(e, DiarTurns) for e in events)


def test_health_carries_the_last_diarization_time():
    frames = [LOUD] * 10 + [QUIET] + [LOUD] * 10 + [QUIET]  # chunks end at 5.5 s and 11 s; the window runs at 10 s
    diarizer = FakeDiarizer([[]])
    transcriber = FakeTranscriber([[Word(w="a", t0=0.0, t1=0.5, p=1.0)], [Word(w="b", t0=0.0, t1=0.5, p=1.0)]])
    start = StartMessage(session_id="s1", file="x.wav")
    events = list(run_session(start, ListSource(frames), transcriber, now=ticking(0.1), diarizer=diarizer))
    healths = [e for e in events if isinstance(e, Health)]
    assert healths[0].gpu_ms_diar == 0.0
    assert healths[-1].gpu_ms_diar > 0.0


def test_source_end_diarizes_the_tail_before_ending():
    frames = [LOUD] * 20 + [QUIET] * 6  # 13 s: one scheduled window at 10 s, the last 3 s only reach finish
    diarizer = FakeDiarizer([[], [LocalSpeaker("SPEAKER_00", np.array([1.0, 0.0], dtype=np.float32), [(10.5, 12.0)])]])
    start = StartMessage(session_id="s1", file="x.wav")
    events = list(run_session(start, ListSource(frames), FakeTranscriber([]), now=ticking(0.0), diarizer=diarizer))
    assert diarizer.calls == [10.0, 13.0]
    last = [e for e in events if isinstance(e, DiarTurns)][-1]
    assert (last.window.t0, last.window.t1) == (0.0, 13.0)
    assert [(t.t0, t.speaker_id) for t in last.turns] == [(10.5, "S1")]
    assert events[-1] == SessionEnded(reason="source_ended")


def test_stop_skips_the_tail_window():
    stop = threading.Event()

    class StopsAt13(ListSource):
        def frames(self):
            for i, frame in enumerate(self._frames):
                if i == 26:
                    stop.set()
                yield frame

    diarizer = FakeDiarizer([])
    start = StartMessage(session_id="s1", file="x.wav")
    events = list(run_session(start, StopsAt13([LOUD] * 30), FakeTranscriber([]), now=ticking(0.0), stop=stop, diarizer=diarizer))
    assert diarizer.calls == [10.0]
    assert events[-1] == SessionEnded(reason="stopped")


def test_session_times_are_absolute_from_start_at():
    transcriber = FakeTranscriber([[Word(w="one", t0=0.0, t1=0.5, p=1.0)]] * 3)
    start = StartMessage(session_id="s1", file="x.wav", start_at=600)
    events = list(run_session(start, ListSource([LOUD] * 20, first_t=600.0), transcriber, now=ticking(0.0)))
    assert isinstance(events[0], SessionStarted) and events[0].start_at == 600.0
    segments = [e for e in events if isinstance(e, AsrSegment)]
    assert segments and all(e.t0 >= 600.0 for e in segments)
    assert [h.t for h in events if isinstance(h, Health)][0] > 600.0


def test_stop_at_ends_the_session_as_source_ended():
    start = StartMessage(session_id="s1", file="x.wav", start_at=600, stop_at=610)
    source = ListSource([LOUD] * 40, first_t=600.0)
    events = list(run_session(start, source, FakeTranscriber([[Word(w="a", t0=0.0, t1=0.5, p=1.0)]] * 5), now=ticking(0.0)))
    assert events[-1] == SessionEnded(reason="source_ended")
    assert max(e.t for e in events if isinstance(e, Health)) <= 610.5
    assert source.stopped


def test_a_source_with_no_frames_still_starts_at_start_at():
    start = StartMessage(session_id="s1", file="x.wav", start_at=600)
    events = list(run_session(start, ListSource([], first_t=600.0), FakeTranscriber([]), now=ticking(0.0)))
    assert [type(e) for e in events] == [SessionStarted, SessionEnded]
    assert events[0].start_at == 600.0 and events[1] == SessionEnded(reason="source_ended")


def test_a_source_failing_before_its_first_frame_still_emits_started():
    class Broken(ListSource):
        def frames(self):
            raise RuntimeError("manifest gone")

    start = StartMessage(session_id="s1", file="x.wav", start_at=600)
    events = list(run_session(start, Broken([]), FakeTranscriber([]), now=ticking(0.0)))
    assert isinstance(events[0], SessionStarted) and events[0].start_at == 600.0
    assert events[-1].reason == "error" and "manifest gone" in events[-1].message


def test_behind_s_is_reported_only_for_a_source_with_a_broadcast_start():
    class Live(ListSource):
        def __init__(self, frames):
            super().__init__(frames)
            self.broadcast_start = 1000.0

    start = StartMessage(session_id="s1", file="x.wav")
    tr = lambda: FakeTranscriber([[Word(w="a", t0=0.0, t1=0.5, p=1.0)]] * 3)
    live = [e for e in run_session(start, Live([LOUD] * 3), tr(), now=lambda: 1010.0) if isinstance(e, Health)]
    assert live and live[-1].behind_s == 1010.0 - (1000.0 + 1.5)
    plain = [e for e in run_session(start, ListSource([LOUD] * 3), tr(), now=lambda: 1010.0) if isinstance(e, Health)]
    assert plain and all(h.behind_s is None for h in plain)


def test_nothing_is_processed_past_stop_at():
    def run(stop_at, n=40):
        start = StartMessage(session_id="s1", file="x.wav", start_at=500, stop_at=stop_at)
        tr = FakeTranscriber([[Word(w="a", t0=0.0, t1=0.2, p=1.0)]] * 5)
        diar = FakeDiarizer([[LocalSpeaker("A", np.array([1.0, 0.0], dtype=np.float32), [(0.0, 3.0)])]] * 20)
        return list(run_session(start, ListSource([LOUD] * n, first_t=600.0), tr, now=ticking(0.0), diarizer=diar))

    # stop_at at the first frame: no audio at all.
    events = run(600.0)
    assert [type(e) for e in events] == [SessionStarted, SessionEnded] and events[-1].reason == "source_ended"
    # stop_at mid-frame: the crossing frame is dropped whole.
    for stop_at in (600.0, 603.25, 610.0, 610.25):
        events = run(stop_at)
        assert events[-1] == SessionEnded(reason="source_ended")
        for e in events:
            if isinstance(e, AsrSegment):
                assert e.t1 <= stop_at + 1e-9
            if isinstance(e, DiarTurns):
                assert e.window.t1 <= stop_at + 1e-9
            if isinstance(e, Health):
                assert e.t <= stop_at + 1e-9


def test_recorder_cuts_back_to_start_at(tmp_path):
    r = Recorder(tmp_path, "v")
    r.write_audio(b"\1\0" * 160000)
    r.close()
    r = Recorder(tmp_path, "v")
    r.align(4.0)
    r.close()
    assert (tmp_path / "v" / "audio.raw").stat().st_size == 128000


def test_recorder_pads_a_gap_with_silence(tmp_path):
    r = Recorder(tmp_path, "v")
    r.align(2.0)
    r.close()
    assert (tmp_path / "v" / "audio.raw").read_bytes() == b"\0" * 64000


def test_recorder_without_start_at_appends(tmp_path):
    r = Recorder(tmp_path, "v")
    r.write_audio(b"ab")
    r.close()
    r = Recorder(tmp_path, "v")
    r.write_audio(b"cd")
    r.close()
    assert (tmp_path / "v" / "audio.raw").read_bytes() == b"abcd"


def test_session_aligns_the_recording_to_where_the_audio_really_starts(tmp_path):
    source = ListSource([LOUD], first_t=3.0)
    recorder = Recorder(tmp_path, "al")
    list(run_session(StartMessage(session_id="al", file="x", start_at=2.0), source, FakeTranscriber([]), recorder=recorder, now=ticking(0.01)))
    recorder.close()
    data = (tmp_path / "al" / "audio.raw").read_bytes()
    assert data == b"\0" * 96000 + LOUD


def test_overlap_reads_a_boundary_word_once_from_the_chunk_that_heard_it_whole():
    frames = [LOUD] * 10 + [QUIET] + [LOUD] * 10 + [QUIET]  # chunks cut at 5.5 s and 11 s
    transcriber = FakeTranscriber([
        # Chunk 1 (0 to 5.5 s): "cut" ends inside the held-back last second, so chunk 2 gives it.
        [Word(w="one", t0=1.0, t1=1.4, p=1.0), Word(w="cut", t0=4.9, t1=5.3, p=1.0)],
        # Chunk 2 heard from 3.5 s: "one" is old context, "cut" whole, "two" new, "end" held back.
        [Word(w="cut", t0=1.4, t1=1.8, p=1.0), Word(w="two", t0=4.0, t1=4.4, p=1.0), Word(w="end", t0=6.8, t1=7.2, p=1.0)],
        # The flush hears the held-back second again from 9 s, so nothing said last is lost.
        [Word(w="end", t0=1.3, t1=1.7, p=1.0)],
    ])
    start = StartMessage(session_id="s1", file="x.wav")
    events = list(run_session(start, ListSource(frames), transcriber, now=ticking(0.0)))
    assert [w.w for e in events if isinstance(e, AsrSegment) for w in e.words] == ["one", "cut", "two", "end"]


class OneFrameFeed:
    """Holds one caption frame until the audio clock reaches it."""

    def __init__(self, frame) -> None:
        self.frame = frame

    def finish(self, timeout=None):
        return True

    def take(self, upto_t: float):
        if self.frame is None or self.frame.t > upto_t:
            return []
        frame, self.frame = self.frame, None
        return [frame]


def test_a_caption_frame_follows_the_audio_that_reached_its_time_and_is_recorded(tmp_path: Path):
    import base64

    from speech.events import CaptionFrame

    frame = CaptionFrame(t=0.7, ocr_text="TYLER KENDALL", jpeg_b64=base64.b64encode(b"jpeg").decode())
    recorder = Recorder(tmp_path, "s1")
    start = StartMessage(session_id="s1", file="x.wav")
    events = list(run_session(start, ListSource([QUIET] * 3), FakeTranscriber([]), recorder=recorder, now=ticking(0.0), captions=OneFrameFeed(frame)))
    recorder.close()
    # Frames are 0.5 s: the second one takes the clock to 1.0 s, past 0.7.
    assert [e.type for e in events].index("caption.frame") < [e.type for e in events].index("session.ended")
    assert events[-1] == SessionEnded(reason="source_ended")
    assert (tmp_path / "s1" / "frames" / "0.700.jpg").read_bytes() == b"jpeg"
    row = json.loads((tmp_path / "s1" / "frames.jsonl").read_text())
    assert row == {"t": 0.7, "file": "0.700.jpg", "ocr_text": "TYLER KENDALL"}
    logged = [json.loads(line) for line in (tmp_path / "s1" / "events.jsonl").read_text().splitlines()]
    assert {"type": "caption.frame", "t": 0.7, "ocr_text": "TYLER KENDALL"} in logged


def test_a_live_edge_source_stamps_started_at_with_its_first_sample_time():
    class Edge(ListSource):
        first_sample_at = None

        def frames(self):
            # Known only once the first sample has been read, as a real source does.
            self.first_sample_at = 1_800_000_000.0
            yield from self._frames

    start = StartMessage(session_id="s1", url="https://yt/v", config=SessionConfig(live_edge=True))
    events = list(run_session(start, Edge([LOUD] * 2), FakeTranscriber([]), now=ticking(0.0)))
    started = next(e for e in events if isinstance(e, SessionStarted))
    assert started.started_at == "2027-01-15T08:00:00+00:00"
    assert started.config.live_edge is True


WHOLE = SessionConfig(diar_mode="whole")
ONE_VOICE = [[LocalSpeaker("SPEAKER_00", np.array([1.0, 0.0], dtype=np.float32), [(0.0, 2.5)])]]


def test_whole_mode_diarizes_once_at_the_end(tmp_path: Path):
    fixture = str(Path(__file__).parent / "fixtures" / "tone-3s.wav")
    for recorder in (None, Recorder(tmp_path, "s1")):
        diarizer = FakeDiarizer(ONE_VOICE)
        start = StartMessage(session_id="s1", file=fixture, config=WHOLE, record=recorder is not None)
        events = list(run_session(start, FileSource(fixture, speed=0), FakeTranscriber([[Word(w="tone", t0=0.0, t1=0.5, p=1.0)]]), recorder=recorder, now=ticking(0.0), diarizer=diarizer))
        # Once, over the whole recording, whether the audio was kept in memory or read back from the recording.
        assert diarizer.calls == [3.0]
        kinds = [type(e).__name__ for e in events]
        assert kinds[-3:] == ["DiarTurns", "SpeakerVoices", "SessionEnded"] and kinds.count("DiarTurns") == 1
        assert kinds.index("DiarTurns") > max(i for i, k in enumerate(kinds) if k == "AsrSegment")
        turns = next(e for e in events if isinstance(e, DiarTurns))
        assert (turns.window.t0, turns.window.t1) == (0.0, 3.0) and [t.speaker_id for t in turns.turns] == ["S1"]
        assert any(isinstance(e, Health) and e.phase == "diarizing" for e in events)
        assert events[-1] == SessionEnded(reason="source_ended")


def test_whole_mode_stopped_skips_diarization():
    stop = threading.Event()

    class StopsMidway(ListSource):
        def frames(self):
            for i, frame in enumerate(self._frames):
                if i == 4:
                    stop.set()
                yield frame

    diarizer = FakeDiarizer(ONE_VOICE)
    start = StartMessage(session_id="s1", file="x.wav", config=WHOLE)
    events = list(run_session(start, StopsMidway([LOUD] * 30), FakeTranscriber([]), now=ticking(0.0), stop=stop, diarizer=diarizer))
    assert diarizer.calls == [] and not any(isinstance(e, DiarTurns) for e in events)
    assert events[-1] == SessionEnded(reason="stopped")


class Inspected(ListSource):
    """A source that can say what it is before it is read, as a YouTube URL can."""

    def __init__(self, probe: Probe) -> None:
        super().__init__([LOUD] * 4)
        self._probe = probe
        self.read = False
        self.media = None
        self.duration_s = None

    def inspect(self) -> Probe:
        self.media, self.duration_s = self._probe.media, self._probe.duration_s
        return self._probe

    def frames(self):
        self.read = True
        yield from super().frames()


def test_whole_mode_refuses_live_and_long():
    start = StartMessage(session_id="s1", url="https://youtube.com/watch?v=abc", config=WHOLE)
    for probe, word in ((Probe(live=True, duration_s=None, media_url="m"), "live"), (Probe(live=False, duration_s=5 * 3600.0, media_url="m"), "4 hours")):
        source = Inspected(probe)
        diarizer = FakeDiarizer(ONE_VOICE)
        events = list(run_session(start, source, FakeTranscriber([]), now=ticking(0.0), diarizer=diarizer))
        assert isinstance(events[0], SessionStarted)
        assert events[-1].reason == "error" and word in events[-1].message
        assert not source.read and diarizer.calls == []


def test_whole_mode_carries_the_media_and_the_length():
    media = Media(title="Fed chair interview", channel="Bloomberg Television", description="00:10 - Jay Powell, Fed", duration_s=2.0)
    source = Inspected(Probe(live=False, duration_s=2.0, media_url="m", media=media))
    start = StartMessage(session_id="s1", url="https://youtube.com/watch?v=abc", config=WHOLE)
    events = list(run_session(start, source, FakeTranscriber([]), now=ticking(0.0), diarizer=FakeDiarizer(ONE_VOICE)))
    assert events[0].media == media
    assert all(e.duration_s == 2.0 for e in events if isinstance(e, Health))
    # A live session says nothing about media.
    plain = list(run_session(StartMessage(session_id="s1", file="x.wav"), ListSource([LOUD] * 2), FakeTranscriber([]), now=ticking(0.0)))
    assert plain[0].media is None


def test_whole_mode_keeps_alive_while_waiting(monkeypatch):
    monkeypatch.setattr("speech.session.WHOLE_POLL_S", 0.01)
    lock = threading.Lock()
    lock.acquire()
    diarizer = FakeDiarizer(ONE_VOICE)
    start = StartMessage(session_id="s1", file="x.wav", config=WHOLE)
    # Every look at the clock is 31 s later, so each failed try for the lock is due a keep-alive.
    session = run_session(start, ListSource([LOUD] * 4), FakeTranscriber([]), now=ticking(31.0), diarizer=diarizer, whole_lock=lock)
    seen = []
    for event in session:
        seen.append(event)
        if isinstance(event, Health) and event.phase == "waiting":
            break
    assert diarizer.calls == [], "another video holds the diarizer"
    lock.release()
    rest = list(session)
    assert [type(e).__name__ for e in rest if not isinstance(e, Health)] == ["SpeakerNew", "DiarTurns", "SpeakerVoices", "SessionEnded"]
    assert lock.acquire(timeout=1), "the lock is given back after the pass"


def test_whole_mode_stopped_while_waiting_ends_as_stopped(monkeypatch):
    monkeypatch.setattr("speech.session.WHOLE_POLL_S", 0.01)
    lock = threading.Lock()
    lock.acquire()
    stop = threading.Event()
    diarizer = FakeDiarizer(ONE_VOICE)
    start = StartMessage(session_id="s1", file="x.wav", config=WHOLE)
    session = run_session(start, ListSource([LOUD] * 4), FakeTranscriber([]), now=ticking(31.0), stop=stop, diarizer=diarizer, whole_lock=lock)
    for event in session:
        if isinstance(event, Health) and event.phase == "waiting":
            stop.set()
            break
    assert list(session)[-1] == SessionEnded(reason="stopped") and diarizer.calls == []


def test_whole_mode_reports_a_diarizer_that_fails_and_frees_the_lock():
    class Broken:
        name = "broken"

        def diarize(self, audio):
            raise RuntimeError("CUDA out of memory")

    lock = threading.Lock()
    start = StartMessage(session_id="s1", file="x.wav", config=WHOLE)
    events = list(run_session(start, ListSource([LOUD] * 4), FakeTranscriber([]), now=ticking(0.0), diarizer=Broken(), whole_lock=lock))
    assert events[-1].reason == "error" and "CUDA out of memory" in events[-1].message
    assert lock.acquire(timeout=1)
