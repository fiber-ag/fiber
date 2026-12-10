import threading

import pytest

from fiber_speech.asr import Word, place
from fiber_speech.feed import BYTES_PER_S, Feed, StreamEnded


def test_place_moves_words_onto_the_stream_clock_and_drops_noise():
    raw = [
        [Word(0.0, 1.5, " Rates"), Word(1.5, 4.2, " are on hold.")],
        [Word(4.2, 6.0, " [Music]")],
        [Word(6.0, 6.5, " ["), Word(6.5, 7.0, "Music"), Word(7.0, 7.5, "]")],
        [Word(7.5, 8.0, " (applause)"), Word(8.0, 9.0, " Thank you.")],
        [Word(28.0, 31.4, " edge")],
    ]
    assert place(60.0, 30.0, raw) == [
        [Word(60.0, 61.5, " Rates"), Word(61.5, 64.2, " are on hold.")],
        [Word(68.0, 69.0, " Thank you.")],
        [Word(88.0, 90.0, " edge")],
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


def chunks(connections, chunk_s: float, n: int, sleep=lambda s: None, **kw) -> tuple[Feed, list[tuple[float, float]]]:
    wall = [0.0]
    feed = Feed(fake_source(connections, wall), chunk_s=chunk_s, now=lambda: wall[0], sleep=sleep, **kw)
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


def test_a_resumed_session_keeps_its_t0_and_continues_after_its_last_segment():
    feed, got = chunks([(1100.0, 2.0, 1.0)], chunk_s=1, n=2, started_at=1000.0, t=40.0)
    assert (got, feed.started_at) == ([(100.0, 1.0), (101.0, 1.0)], 1000.0)
    _, got = chunks([(1010.0, 1.0, 1.0)], chunk_s=1, n=1, started_at=1000.0, t=40.0)
    assert got == [(40.0, 1.0)]


def test_failed_connections_back_off_then_give_up():
    sleeps: list[float] = []

    def connect():
        raise OSError("403 expired")

    feed = Feed(connect, chunk_s=1, now=lambda: 0.0, sleep=sleeps.append, max_failures=4)
    with pytest.raises(RuntimeError, match="no audio after 4 attempts"):
        list(feed)
    assert sleeps == [2, 4, 8]


def test_stop_ends_the_feed_mid_connection():
    stop = threading.Event()

    def connect():
        while True:
            yield b"\x00\x00" * 8000

    feed = Feed(connect, chunk_s=1, stop=stop, now=lambda: 0.0)
    got = []
    for chunk in feed:
        got.append(chunk.t0)
        stop.set()
    assert got == [0.0]


def test_a_finished_broadcast_ends_the_feed_after_its_last_audio():
    calls = []

    def connect():
        calls.append(len(calls))
        if len(calls) > 1:
            raise StreamEnded("was_live")
        yield b"\x00\x00" * int(2.5 * BYTES_PER_S / 2)

    sleeps: list[float] = []
    got = [(c.t0, c.seconds) for c in Feed(connect, chunk_s=1, now=lambda: 0.0, sleep=sleeps.append)]
    assert (got, len(calls), sleeps) == ([(0.0, 1.0), (1.0, 1.0)], 2, [1])


def test_an_upload_is_cut_on_its_audio_clock_from_the_resume_point_and_ends_with_its_file():
    from fiber_speech.feed import upload_time, vod_chunks

    pieces = [b"\x01\x00" * (BYTES_PER_S // 4)] * 9  # 4.5 s in half-second pieces, as fast as it is read
    chunks = list(vod_chunks(iter(pieces), chunk_s=2.0, t=100.0))
    assert [(c.t0, c.seconds) for c in chunks] == [(100.0, 2.0), (102.0, 2.0)]
    chunks = list(vod_chunks(iter(pieces + [b"\x01\x00" * (BYTES_PER_S // 2)]), chunk_s=2.0))
    assert [(c.t0, c.seconds) for c in chunks] == [(0.0, 2.0), (2.0, 2.0), (4.0, 1.5)]
    stop = threading.Event()
    stop.set()
    assert list(vod_chunks(iter(pieces), chunk_s=2.0, stop=stop)) == []
    assert upload_time({"timestamp": 1_765_000_000}) == 1_765_000_000.0
    assert upload_time({"upload_date": "20261101"}) == 1_793_491_200.0
    assert upload_time({}) is None
