import numpy as np

from fiber_speech.asr import Word
from fiber_speech.speakers import Registry, Turn, split_by_speaker, word_speakers
from fiber_speech.store import Segment

WORDS = [Word(0.0, 0.5, " Rates"), Word(0.5, 1.0, " are"), Word(1.0, 1.5, " on"), Word(1.5, 2.0, " hold."),
         Word(2.0, 2.4, " Is"), Word(2.4, 2.8, " that"), Word(2.8, 3.2, " priced?")]


def test_each_word_takes_the_turn_that_overlaps_it_most_and_gaps_take_a_neighbour():
    turns = [Turn(0.2, 1.9, "S1"), Turn(1.9, 2.3, "S2"), Turn(2.5, 3.5, "S2")]
    assert word_speakers(WORDS, turns) == ["S1", "S1", "S1", "S1", "S2", "S2", "S2"]
    assert word_speakers(WORDS[:2], [Turn(0.7, 1.0, "S3")]) == ["S3", "S3"]
    assert word_speakers(WORDS[:2], []) == [None, None]


def test_a_segment_splits_where_the_speaker_changes():
    speakers = ["S1", "S1", "S1", "S1", "S2", "S2", "S2"]
    assert split_by_speaker(WORDS, speakers) == [
        Segment(0.0, 2.0, "Rates are on hold.", "S1"),
        Segment(2.0, 3.2, "Is that priced?", "S2"),
    ]


def test_a_one_word_flicker_joins_its_neighbour_and_the_majority_names_the_part():
    assert split_by_speaker(WORDS, ["S1", "S1", "S2", "S1", "S1", "S1", "S1"]) == [
        Segment(0.0, 3.2, "Rates are on hold. Is that priced?", "S1"),
    ]
    assert split_by_speaker(WORDS, ["S2", "S1", "S1", "S1", "S3", "S3", "S3"]) == [
        Segment(0.0, 2.0, "Rates are on hold.", "S1"),
        Segment(2.0, 3.2, "Is that priced?", "S3"),
    ]


def unit(*v: float) -> np.ndarray:
    a = np.array(v, dtype=np.float64)
    return a / np.linalg.norm(a)


def test_registry_keeps_ids_across_windows_by_cosine_similarity():
    reg = Registry(threshold=0.7)
    assert reg.assign({"SPEAKER_00": unit(1, 0, 0), "SPEAKER_01": unit(0, 1, 0)}) == {"SPEAKER_00": "S1", "SPEAKER_01": "S2"}
    # The next window's local labels are arbitrary: what counts is the voice.
    assert reg.assign({"SPEAKER_00": unit(0.1, 1, 0), "SPEAKER_01": unit(1, 0.1, 0)}) == {"SPEAKER_00": "S2", "SPEAKER_01": "S1"}
    assert reg.assign({"SPEAKER_00": unit(0, 0, 1)}) == {"SPEAKER_00": "S3"}


def test_registry_matches_one_to_one_and_skips_empty_embeddings():
    reg = Registry(threshold=0.7)
    reg.assign({"A": unit(1, 0)})
    got = reg.assign({"A": unit(1, 0.2), "B": unit(1, 0.3), "C": np.array([np.nan, np.nan])})
    assert got == {"A": "S1", "B": "S2"}


def test_a_matched_centroid_moves_toward_the_new_embedding():
    reg = Registry(threshold=0.5)
    reg.assign({"A": unit(1, 0)})
    assert reg.assign({"A": unit(0, 1)}) == {"A": "S2"}
    assert reg.assign({"A": unit(1, 0.5)}) == {"A": "S1"}
    assert len(reg.centroids) == 2
    assert np.allclose(reg.centroids[0], (unit(1, 0) + unit(1, 0.5)) / 2)


def test_diarization_runs_on_a_rolling_window_and_turns_land_on_the_stream_clock():
    from fiber_speech.engine import Transcriber
    from fiber_speech.feed import BYTES_PER_S, Chunk

    seen: list[int] = []

    def diarize(audio):
        seen.append(len(audio) // 16_000)
        return [Turn(0.0, len(audio) / 16_000, "SPEAKER_00")], {"SPEAKER_00": unit(1, 0)}

    def asr(pcm):
        return [[Word(0.0, 0.5, " Hello"), Word(0.5, 1.0, " there.")]]

    t = Transcriber(asr, diarize, threshold=0.7, window_s=3)
    silence = bytes(2 * BYTES_PER_S)
    assert t.process(Chunk(10.0, silence)) == [Segment(10.0, 11.0, "Hello there.", "S1")]
    t.process(Chunk(12.0, silence))
    assert (seen, t.audio_t0) == ([2, 3], 11.0)
    t.process(Chunk(40.0, silence))
    assert (seen[-1], t.audio_t0) == (2, 40.0)


def test_snapshot_and_restore_keep_labels():
    reg = Registry(threshold=0.7)
    reg.assign({"A": unit(1, 0, 0), "B": unit(0, 1, 0)})
    snap = reg.snapshot()
    assert sorted(snap) == ["S1", "S2"] and snap["S2"][1] == 1
    again = Registry(threshold=0.7)
    again.restore(snap)
    assert again.assign({"a": unit(0.1, 1, 0)}) == {"a": "S2"}
    assert again.assign({"b": unit(0, 0, 1)}) == {"b": "S3"}
    assert again.snapshot()["S2"][1] == 2


def test_restore_keeps_gaps_in_labels():
    reg = Registry(threshold=0.7)
    reg.restore({"S3": (unit(1, 0), 4)})
    assert reg.assign({"a": unit(1, 0), "b": unit(0, 1)}) == {"a": "S3", "b": "S4"}
