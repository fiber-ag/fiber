from speech.clock import SAMPLE_RATE, StreamClock


def test_clock_counts_samples_into_seconds():
    clock = StreamClock()
    assert clock.t == 0.0
    assert clock.advance(SAMPLE_RATE) == (0.0, 1.0)
    assert clock.advance(SAMPLE_RATE // 2) == (1.0, 1.5)
    assert clock.t == 1.5


def test_clock_is_monotonic_across_many_frames():
    clock = StreamClock()
    last = 0.0
    for _ in range(10_000):
        t0, t1 = clock.advance(8000)
        assert t0 == last and t1 > t0
        last = t1


def test_clock_starts_at_its_offset():
    c = StreamClock(start_s=120.0)
    assert c.t == 120.0
    assert c.advance(8000) == (120.0, 120.5)
