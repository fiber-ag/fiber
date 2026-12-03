import pytest

from fiber_stream.asr import Segment, place
from fiber_stream.feed import BYTES_PER_S, Feed


def test_place_moves_segments_onto_the_stream_clock_and_drops_noise():
    raw = [
        Segment(0.0, 4.2, " Rates are on hold."),
        Segment(4.2, 6.0, " [Music]"),
        Segment(6.0, 7.5, " ♪♪ "),
        Segment(7.5, 9.0, " (applause) Thank you, Mr. Chair."),
        Segment(28.0, 31.4, " cut at the edge"),
    ]
    assert place(60.0, 30.0, raw) == [
        Segment(60.0, 64.2, "Rates are on hold."),
        Segment(67.5, 69.0, "Thank you, Mr. Chair."),
        Segment(88.0, 90.0, "cut at the edge"),
    ]


def fake_source(connections: list[tuple[float, float, float]], wall: list[float]):
    """Each connection is (wall time its audio starts, seconds of audio, piece size in seconds)."""
    pending = list(connections)

    def connect():
        wall[0], seconds, piece = pending.pop(0)
        data = b"\x01\x00" * int(seconds * BYTES_PER_S / 2)
        step = int(piece * BYTES_PER_S)
        for i in range(0, len(data), step):
            yield data[i : i + step]

    return connect


def chunks(connections, chunk_s: float, n: int, sleep=lambda s: None) -> tuple[Feed, list[tuple[float, float]]]:
    wall = [0.0]
    feed = Feed(fake_source(connections, wall), chunk_s=chunk_s, now=lambda: wall[0], sleep=sleep)
    it = iter(feed)
    return feed, [(c.t0, c.seconds) for c in (next(it) for _ in range(n))]


def test_reconnect_continues_the_clock_past_a_dropped_short_tail():
    sleeps: list[float] = []
    feed, got = chunks([(1000.0, 2.5, 0.3), (1001.0, 2.0, 0.7)], chunk_s=1, n=4, sleep=sleeps.append)
    assert got == [(0.0, 1.0), (1.0, 1.0), (2.5, 1.0), (3.5, 1.0)]
    assert (feed.started_at, feed.reconnects, sleeps) == (1000.0, 1, [1])


def test_reconnect_after_a_wall_gap_jumps_the_clock_forward():
    _, got = chunks([(1000.0, 2.0, 1.0), (1030.0, 1.0, 1.0)], chunk_s=1, n=3)
    assert got == [(0.0, 1.0), (1.0, 1.0), (30.0, 1.0)]


def test_a_partial_chunk_of_at_least_a_second_is_flushed_at_disconnect():
    _, got = chunks([(1000.0, 3.5, 0.5), (1000.0, 1.0, 1.0)], chunk_s=2, n=3)
    assert got == [(0.0, 2.0), (2.0, 1.5), (3.5, 1.0)]


def test_failed_connections_back_off_then_give_up():
    sleeps: list[float] = []

    def connect():
        raise OSError("403 expired")

    feed = Feed(connect, chunk_s=1, now=lambda: 0.0, sleep=sleeps.append, max_failures=4)
    with pytest.raises(RuntimeError, match="no audio after 4 attempts"):
        list(feed)
    assert sleeps == [2, 4, 8]


def test_the_first_chunk_starts_the_clock_at_zero_on_a_moving_wall_clock():
    ticks = iter(range(1000, 2000))
    feed = Feed(fake_source([(0.0, 1.0, 1.0)], [0.0]), chunk_s=1, now=lambda: float(next(ticks)), sleep=lambda s: None)
    assert (next(iter(feed)).t0, feed.started_at) == (0.0, 1000.0)
