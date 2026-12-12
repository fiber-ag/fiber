import numpy as np

from speech.diarization import Diarization, diarize_whole
from speech.diarizer import FakeDiarizer, LocalSpeaker
from speech.events import DiarTurns, SessionConfig, SpeakerMerged, SpeakerNew, SpeakerVoices
from speech.registry import Registry

FRAME = np.zeros(8000, dtype=np.float32)  # 0.5 s


def emb(*xs: float) -> np.ndarray:
    return np.array(xs, dtype=np.float32)


def feed(d: Diarization, seconds: float, start: float = 0.0) -> list:
    out = []
    t = start
    while t < start + seconds - 1e-9:
        t = round(t + 0.5, 3)
        out += d.push(FRAME, t)
    return out


def ticking():
    clock = {"now": 0.0}

    def now() -> float:
        clock["now"] += 0.25
        return clock["now"]

    return now


def test_nothing_before_the_first_step():
    d = Diarization(SessionConfig(), FakeDiarizer([]))
    assert feed(d, 9.5) == []


def test_first_window_is_short_and_starts_at_zero():
    fake = FakeDiarizer([[LocalSpeaker("SPEAKER_00", emb(1, 0), [(1.0, 6.0)])]])
    d = Diarization(SessionConfig(), fake, now=ticking())
    events = feed(d, 10.0)
    assert fake.calls == [10.0]
    new, turns, voices = events
    assert new == SpeakerNew(speaker_id="S1", first_seen_t=1.0)
    # A new voice's voiceprint goes out with the window that first heard it.
    assert [(v.speaker_id, v.n) for v in voices.voices] == [("S1", 1)]
    assert isinstance(turns, DiarTurns)
    assert (turns.window.t0, turns.window.t1) == (0.0, 10.0)
    assert [(t.t0, t.t1, t.speaker_id) for t in turns.turns] == [(1.0, 6.0, "S1")]
    assert turns.matches[0].new and turns.matches[0].speech_s == 5.0
    assert turns.gpu_ms == 250.0 and d.gpu_ms == 250.0


def test_window_is_capped_and_turns_are_absolute():
    script = [[] for _ in range(6)] + [[LocalSpeaker("SPEAKER_00", emb(1, 0), [(0.5, 2.0)])]]
    fake = FakeDiarizer(script)
    d = Diarization(SessionConfig(), fake)
    events = feed(d, 70.0)
    assert fake.calls[-1] == 60.0
    turns = events[-2]
    assert (turns.window.t0, turns.window.t1) == (10.0, 70.0)
    assert [(t.t0, t.t1) for t in turns.turns] == [(10.5, 12.0)]


def test_same_voice_keeps_its_id_across_windows():
    voice = [LocalSpeaker("SPEAKER_00", emb(1, 0.05), [(0.0, 8.0)])]
    fake = FakeDiarizer([voice, [LocalSpeaker("SPEAKER_01", emb(1, 0.1), [(2.0, 9.0)])]])
    d = Diarization(SessionConfig(), fake)
    events = feed(d, 20.0)
    turns = [e for e in events if isinstance(e, DiarTurns)]
    assert [t.turns[0].speaker_id for t in turns] == ["S1", "S1"]
    assert turns[1].matches[0].scores["S1"] > 0.99
    assert [e for e in events if isinstance(e, SpeakerNew)] == [SpeakerNew(speaker_id="S1", first_seen_t=0.0)]


def test_short_local_is_skipped_not_matched():
    fake = FakeDiarizer([[LocalSpeaker("SPEAKER_00", emb(1, 0), [(0.0, 1.0)])]])
    events = feed(Diarization(SessionConfig(), fake), 10.0)
    [turns] = events
    assert turns.turns == [] and turns.matches[0].speaker_id is None and turns.matches[0].scores == {}


def test_local_without_embedding_is_skipped_not_matched():
    fake = FakeDiarizer([[LocalSpeaker("A", None, [(0.0, 5.0)]), LocalSpeaker("B", emb(np.nan, 1), [(5.0, 9.0)])]])
    [turns] = feed(Diarization(SessionConfig(), fake), 10.0)
    assert [m.speaker_id for m in turns.matches] == [None, None]
    assert turns.turns == []


def test_silent_window_emits_turns_with_nothing():
    [turns] = feed(Diarization(SessionConfig(), FakeDiarizer([[]])), 10.0)
    assert turns.turns == [] and turns.matches == []


def test_merge_runs_on_its_own_schedule():
    config = SessionConfig(merge_every_s=20.0, match_threshold=0.99, merge_threshold=0.9)
    a = LocalSpeaker("SPEAKER_00", emb(1, 0), [(0.0, 4.0)])
    b = LocalSpeaker("SPEAKER_01", emb(1, 0.3), [(5.0, 9.0)])  # 0.958: a new speaker at 0.99, merged at 0.9
    fake = FakeDiarizer([[a, b], []])
    events = feed(Diarization(config, fake), 20.0)
    assert [type(e).__name__ for e in events] == ["SpeakerNew", "SpeakerNew", "DiarTurns", "SpeakerVoices", "DiarTurns", "SpeakerMerged", "SpeakerVoices"]
    assert events[-2] == SpeakerMerged(speaker_id="S2", into="S1", score=0.958)
    # Only the voiceprints that changed are sent again: here the one survivor, averaged over both windows.
    assert [(v.speaker_id, v.n, len(v.embedding)) for v in events[-1].voices] == [("S1", 2, 2)]


def test_finish_runs_a_last_window_over_the_tail_then_merges():
    config = SessionConfig(merge_every_s=100.0, match_threshold=0.99, merge_threshold=0.9)
    a = LocalSpeaker("SPEAKER_00", emb(1, 0), [(0.0, 4.0)])
    b = LocalSpeaker("SPEAKER_01", emb(1, 0.3), [(5.0, 9.0)])
    fake = FakeDiarizer([[], [a, b]])
    d = Diarization(config, fake)
    feed(d, 13.0)
    events = d.finish(13.0)
    assert fake.calls == [10.0, 13.0]
    assert [type(e).__name__ for e in events] == ["SpeakerNew", "SpeakerNew", "DiarTurns", "SpeakerMerged", "SpeakerVoices"]
    assert (events[2].window.t0, events[2].window.t1) == (0.0, 13.0)
    assert events[-2] == SpeakerMerged(speaker_id="S2", into="S1", score=0.958)


def test_finish_on_a_window_boundary_only_merges():
    fake = FakeDiarizer([[]])
    d = Diarization(SessionConfig(), fake)
    feed(d, 10.0)
    assert d.finish(10.0) == []
    assert fake.calls == [10.0]


def test_finish_with_no_audio_does_nothing():
    fake = FakeDiarizer([])
    assert Diarization(SessionConfig(), fake).finish(0.0) == []
    assert fake.calls == []


def test_diarization_first_window_is_one_step_after_start_t():
    d = Diarization(SessionConfig(), FakeDiarizer([[]]), start_t=600.0)
    assert d.push(FRAME, 605.0) == [] and d.push(FRAME, 610.0) != []


def test_persist_is_called_after_each_window_and_merge_and_oserror_is_swallowed():
    saved = []
    voice = [LocalSpeaker("SPEAKER_00", emb(1, 0.05), [(0.0, 8.0)])]
    d = Diarization(SessionConfig(), FakeDiarizer([voice]), persist=lambda s: saved.append(s))
    feed(d, 10.0)
    assert saved and saved[0]["entries"][0]["speaker_id"] == "S1"

    def full(_):
        raise OSError("disk full")

    d = Diarization(SessionConfig(), FakeDiarizer([voice]), persist=full)
    assert any(isinstance(e, DiarTurns) for e in feed(d, 10.0))


def test_persist_is_called_after_a_merge_that_merged():
    from speech.registry import Registry

    r = Registry(0.99, 0.5)
    r.match([(emb(1, 0), 0, 1), (emb(0.9, 0.3), 0, 1)])
    saved = []
    d = Diarization(SessionConfig(), FakeDiarizer([]), registry=r, persist=lambda s: saved.append(s))
    events = d.finish(1.0)
    assert any(isinstance(e, SpeakerMerged) for e in events)
    assert len(saved[-1]["entries"]) == 1


def test_whole_gives_one_window_and_talk_scaled_n():
    # The later-listed speaker talks first: ids follow who is heard first, and n follows how long each talked.
    fake = FakeDiarizer([[
        LocalSpeaker("SPEAKER_00", emb(0, 1), [(350.0, 362.0)]),
        LocalSpeaker("SPEAKER_01", emb(1, 0), [(0.0, 200.0), (210.0, 310.0)]),
        LocalSpeaker("SPEAKER_02", emb(1, 1), [(320.0, 321.0)]),  # too short to be anyone
    ]])
    audio = np.zeros(400 * 16000, dtype=np.float32)
    events = diarize_whole(SessionConfig(), fake, audio, Registry(0.6, 0.75))
    assert fake.calls == [400.0]
    assert [type(e).__name__ for e in events] == ["SpeakerNew", "SpeakerNew", "DiarTurns", "SpeakerVoices"]
    assert [(e.speaker_id, e.first_seen_t) for e in events[:2]] == [("S1", 0.0), ("S2", 350.0)]
    turns = events[2]
    assert (turns.window.t0, turns.window.t1) == (0.0, 400.0)
    assert [(t.t0, t.t1, t.speaker_id) for t in turns.turns] == [(0.0, 200.0, "S1"), (210.0, 310.0, "S1"), (350.0, 362.0, "S2")]
    assert [(m.local, m.speaker_id) for m in turns.matches] == [("SPEAKER_00", "S2"), ("SPEAKER_01", "S1"), ("SPEAKER_02", None)]
    assert [(v.speaker_id, v.n) for v in events[3].voices] == [("S1", 30), ("S2", 1)]


def test_whole_with_no_speaker():
    events = diarize_whole(SessionConfig(), FakeDiarizer([[]]), np.zeros(16000, dtype=np.float32), Registry(0.6, 0.75))
    assert len(events) == 1 and isinstance(events[0], DiarTurns) and events[0].turns == []
    assert not any(isinstance(e, SpeakerVoices) for e in events)
