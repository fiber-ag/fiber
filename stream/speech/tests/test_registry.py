import numpy as np
import pytest

from speech.registry import Registry


def vec(*xs: float) -> np.ndarray:
    return np.array(xs, dtype=np.float32)


A, B, C = vec(1, 0, 0), vec(0, 1, 0), vec(0, 0, 1)


def test_first_window_creates_one_speaker_per_local():
    reg = Registry(0.6, 0.75)
    out = reg.match([(A, 0.0, 5.0), (B, 5.0, 9.0)])
    assert [(a.speaker_id, a.new, a.scores) for a in out] == [("S1", True, {}), ("S2", True, {})]
    assert reg.ids() == ["S1", "S2"]


@pytest.mark.parametrize(
    "embedding, expected_id, expected_new",
    [
        (vec(0.9, 0.1, 0), "S1", False),  # cos ~0.994 to S1
        (vec(0.1, 0.9, 0), "S2", False),
        (vec(0.5, 0.5, 0.7), "S3", True),  # cos ~0.5 to both, below 0.6
    ],
)
def test_second_window_matches_or_creates(embedding, expected_id, expected_new):
    reg = Registry(0.6, 0.75)
    reg.match([(A, 0.0, 5.0), (B, 5.0, 9.0)])
    [out] = reg.match([(embedding, 10.0, 12.0)])
    assert (out.speaker_id, out.new) == (expected_id, expected_new)
    assert set(out.scores) == {"S1", "S2"}


def test_scores_are_rounded_cosines():
    reg = Registry(0.6, 0.75)
    reg.match([(A, 0.0, 1.0)])
    [out] = reg.match([(vec(1, 1, 0), 2.0, 3.0)])
    assert out.scores == {"S1": 0.707}


def test_match_is_one_to_one_within_a_window():
    reg = Registry(0.6, 0.75)
    reg.match([(A, 0.0, 5.0)])
    first, second = reg.match([(vec(1, 0.05, 0), 10.0, 12.0), (vec(1, 0.2, 0), 12.0, 14.0)])
    assert first.speaker_id == "S1" and not first.new
    assert second.speaker_id == "S2" and second.new


def test_the_higher_score_wins_the_contested_entry_regardless_of_order():
    reg = Registry(0.6, 0.75)
    reg.match([(A, 0.0, 5.0)])
    weaker, stronger = reg.match([(vec(1, 0.4, 0), 10.0, 12.0), (vec(1, 0.01, 0), 12.0, 14.0)])
    assert stronger.speaker_id == "S1" and weaker.speaker_id == "S2"


def test_matched_locals_move_the_centroid():
    reg = Registry(0.6, 0.75)
    reg.match([(A, 0.0, 1.0)])
    reg.match([(vec(1, 1, 0), 2.0, 3.0)])  # 0.707, folded in
    [out] = reg.match([(vec(1, 1, 0), 4.0, 5.0)])
    assert out.scores["S1"] > 0.9  # centroid moved toward (1,1,0)


def test_ids_are_never_reused_after_a_merge():
    reg = Registry(0.6, 0.75)
    reg.match([(A, 0.0, 1.0), (vec(1, 0.3, 0), 1.0, 2.0)])  # no entries existed before this window, so both are new
    assert reg.merge() == [("S2", "S1", 0.958)]
    [out] = reg.match([(C, 5.0, 6.0)])
    assert out.speaker_id == "S3"
    assert reg.ids() == ["S1", "S3"]


def test_merge_keeps_the_older_speaker_even_when_it_has_the_higher_id():
    reg = Registry(0.99, 0.9)
    reg.match([(A, 10.0, 11.0)])  # S1, first seen at 10
    [second] = reg.match([(vec(1, 0.3, 0), 0.0, 1.0)])  # 0.958: below 0.99, so S2, first seen at 0
    assert second.speaker_id == "S2" and second.new
    assert reg.merge() == [("S1", "S2", 0.958)]
    assert reg.ids() == ["S2"]


def test_merge_does_nothing_below_the_threshold():
    reg = Registry(0.6, 0.75)
    reg.match([(A, 0.0, 1.0), (B, 1.0, 2.0), (C, 2.0, 3.0)])
    assert reg.merge() == []
    assert reg.ids() == ["S1", "S2", "S3"]


def test_zero_vector_scores_zero_and_becomes_new():
    reg = Registry(0.6, 0.75)
    reg.match([(A, 0.0, 1.0)])
    [out] = reg.match([(vec(0, 0, 0), 2.0, 3.0)])
    assert out.new and out.scores == {"S1": 0.0}


def test_a_restored_registry_matches_a_known_voice_and_numbers_new_ones_after_it():
    import json

    r = Registry(0.6, 0.75)
    r.match([(vec(1, 0, 0), 0, 1), (vec(0, 1, 0), 0, 1)])
    r2 = Registry.restore(json.loads(json.dumps(r.snapshot())), 0.6, 0.75)
    got = r2.match([(vec(1, 0, 0), 5, 6), (vec(0, 0, 1), 5, 6)])
    assert [g.speaker_id for g in got] == ["S1", "S3"] and not got[0].new


def test_floor_numbers_fresh_voices_after_it():
    assert Registry(0.6, 0.75, floor=8).match([(vec(1, 0, 0), 0, 1)])[0].speaker_id == "S9"


def test_restore_takes_the_larger_of_created_and_floor():
    r = Registry.restore({"created": 2, "entries": []}, 0.6, 0.75, floor=5)
    assert r.match([(vec(1, 0), 0, 1)])[0].speaker_id == "S6"


def test_store_round_trips_and_never_leaves_half_a_file(tmp_path):
    from speech.registry_store import RegistryStore

    RegistryStore(tmp_path).save({"created": 2, "entries": []})
    assert RegistryStore(tmp_path).load()["created"] == 2
    assert not (tmp_path / "registry.json.tmp").exists()


def test_store_load_is_none_when_missing_or_corrupt(tmp_path):
    from speech.registry_store import RegistryStore

    assert RegistryStore(tmp_path).load() is None
    (tmp_path / "registry.json").write_text("{not json")
    assert RegistryStore(tmp_path).load() is None
