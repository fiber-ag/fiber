import numpy as np

from speech.chunker import Chunker, rms_silent

FRAME_S = 0.5
SR = 16000


def loud() -> np.ndarray:
    return np.full(int(SR * FRAME_S), 0.3, dtype=np.float32)


def quiet() -> np.ndarray:
    return np.zeros(int(SR * FRAME_S), dtype=np.float32)


def push_all(chunker: Chunker, frames: list[np.ndarray]):
    out = []
    t = 0.0
    for frame in frames:
        chunk = chunker.push(frame, t)
        if chunk is not None:
            out.append(chunk)
        t += FRAME_S
    return out


def test_rms_silent_threshold():
    assert rms_silent(quiet())
    assert not rms_silent(loud())


def test_cuts_at_first_silence_after_min():
    chunker = Chunker(min_s=5.0, max_s=15.0, silence_s=0.5)
    frames = [loud()] * 10 + [quiet()] + [loud()] * 4  # 5 s loud, 0.5 s quiet, 2 s loud
    chunks = push_all(chunker, frames)
    assert len(chunks) == 1
    assert (chunks[0].t0, chunks[0].t1) == (0.0, 5.5)
    assert len(chunks[0].audio) == int(SR * 5.5)


def test_silence_before_min_does_not_cut():
    chunker = Chunker(min_s=5.0, max_s=15.0, silence_s=0.5)
    frames = [loud()] * 4 + [quiet()] + [loud()] * 4  # quiet at 2 s, total 4.5 s
    assert push_all(chunker, frames) == []


def test_hard_cut_at_max():
    chunker = Chunker(min_s=5.0, max_s=15.0, silence_s=0.5)
    chunks = push_all(chunker, [loud()] * 31)
    assert len(chunks) == 1
    assert (chunks[0].t0, chunks[0].t1) == (0.0, 15.0)
    assert chunker.buffered_s == 0.5


def test_all_silent_chunk_is_dropped():
    chunker = Chunker(min_s=5.0, max_s=15.0, silence_s=0.5)
    chunks = push_all(chunker, [quiet()] * 30)
    assert chunks == []
    assert chunker.buffered_s == 0.0


def test_flush_returns_the_tail():
    chunker = Chunker(min_s=5.0, max_s=15.0, silence_s=0.5)
    push_all(chunker, [loud()] * 3)
    tail = chunker.flush()
    assert tail is not None and (tail.t0, tail.t1) == (0.0, 1.5)
    assert chunker.flush() is None


def test_next_chunk_starts_where_the_last_ended():
    chunker = Chunker(min_s=5.0, max_s=15.0, silence_s=0.5)
    chunks = push_all(chunker, ([loud()] * 10 + [quiet()]) * 2)
    assert [(c.t0, c.t1) for c in chunks] == [(0.0, 5.5), (5.5, 11.0)]


def gap() -> np.ndarray:
    """Half a second of speech with a 0.1 s pause in the middle: not silent as a frame, but a gap between words."""
    frame = loud()
    frame[3200:4800] = 0.0
    return frame


def test_forced_cut_goes_to_the_gap_between_words():
    chunker = Chunker(min_s=5.0, max_s=15.0, silence_s=0.5, cut_search_s=5.0)
    frames = [loud()] * 25 + [gap()] + [loud()] * 5  # the pause sits at 12.7 to 12.8 s
    chunks = push_all(chunker, frames)
    assert len(chunks) == 1
    assert chunks[0].t1 == 12.75
    assert abs(chunker.buffered_s - 2.75) < 1e-9  # 2.25 s left after the cut, then one more frame


def test_forced_cut_stays_at_the_max_on_flat_audio():
    chunker = Chunker(min_s=5.0, max_s=15.0, silence_s=0.5, cut_search_s=5.0)
    chunks = push_all(chunker, [loud()] * 31)
    assert (chunks[0].t0, chunks[0].t1) == (0.0, 15.0)


def test_overlap_gives_context_and_hands_the_held_back_second_on():
    chunker = Chunker(min_s=5.0, max_s=15.0, silence_s=0.5, overlap_s=2.0, holdback_s=1.0)
    chunks = push_all(chunker, ([loud()] * 10 + [quiet()]) * 2)
    first, second = chunks
    assert len(first.context) == 0 and (first.keep_from, first.keep_to) == (0.0, 4.5)
    assert len(second.context) == int(SR * 2.0)
    assert second.whisper_t0 == 3.5
    assert (second.keep_from, second.keep_to) == (4.5, 10.0)


def test_the_last_chunk_keeps_everything_to_the_end():
    chunker = Chunker(min_s=5.0, max_s=15.0, silence_s=0.5, overlap_s=2.0, holdback_s=1.0)
    push_all(chunker, [loud()] * 10 + [quiet()] + [loud()] * 3)
    tail = chunker.flush()
    assert tail is not None and (tail.keep_from, tail.keep_to) == (4.5, float("inf"))


def test_a_silent_chunk_after_held_back_speech_is_still_sent():
    chunker = Chunker(min_s=5.0, max_s=15.0, silence_s=0.5, overlap_s=2.0, holdback_s=1.0)
    chunks = push_all(chunker, [loud()] * 10 + [quiet()] * 11)
    # The second chunk is all quiet, but the held-back 4.5 to 5.5 s of the first is loud and must be transcribed.
    assert len(chunks) == 2 and chunks[1].keep_from == 4.5


def test_holdback_beyond_overlap_is_refused():
    import pytest

    with pytest.raises(ValueError):
        Chunker(min_s=5.0, max_s=15.0, silence_s=0.5, overlap_s=0.5, holdback_s=1.0)
