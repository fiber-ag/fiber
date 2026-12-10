import sqlite3
import time
from types import SimpleNamespace

import numpy as np

from fiber_speech.feed import BYTES_PER_S
from fiber_speech.main import parse_args
from fiber_speech.push import Pusher
from fiber_speech.sessions import Full, Manager
from fiber_speech.store import Segment, Store

URL = "https://www.youtube.com/watch?v=vid"


class FakeEngine:
    """rtf is the GPU seconds each audio second costs, charged to the transcriber the way the real engine charges it."""

    model = "fake"
    diarization = False

    def __init__(self, rtf: float = 0.0):
        self.rtf = rtf

    def info(self) -> dict:
        return {"device": "cpu", "cuda": False, "models": {"asr": "fake", "diarization": None}}

    def open(self, voices=None):
        t = SimpleNamespace(compute=0.0, voices=lambda: {})

        def process(c):
            t.compute += self.rtf * c.seconds
            return [Segment(c.t0, c.t0 + c.seconds, f"chunk at {c.t0:.1f}", "S1")]

        t.process = process
        return t


def endless_audio(url: str):
    while True:
        time.sleep(0.005)
        yield b"\x00\x00" * (BYTES_PER_S // 20)


def wait_for(predicate, timeout: float = 5.0):
    deadline = time.monotonic() + timeout
    while not (value := predicate()):
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.02)
    return value


class Fiber:
    """Stands in for POST /speech/sync: stores what it is sent and acks the highest seq per session."""

    def __init__(self, streams=(), stop=()):
        self.requests, self.stored, self.streams, self.stop, self.down = [], {}, list(streams), list(stop), False

    def __call__(self, body: dict) -> dict:
        if self.down:
            raise OSError("connection refused")
        self.requests.append(body)
        acked = {}
        for s in body["sessions"]:
            got = self.stored.setdefault(s["id"], {})
            got.update({g["seq"]: g for g in s["segments"]})
            acked[s["id"]] = max(got, default=0)
        return {"acked": acked, "streams": self.streams, "stop": self.stop}


def manager(tmp_path, probe=lambda url: "vid", **kw) -> Manager:
    return Manager(Store(str(tmp_path / "s.sqlite")), FakeEngine(**kw), endless_audio, probe, chunk_s=0.1)


def segs(n: int) -> list[Segment]:
    return [Segment(i, i + 1, f"s{i}") for i in range(n)]


def sent(fiber: Fiber, i: int = -1) -> list[tuple[str, list[int]]]:
    return [(s["status"], [g["seq"] for g in s["segments"]]) for s in fiber.requests[i]["sessions"]]


def test_each_sync_sends_only_segments_past_the_ack_and_a_failed_sync_resends_them(tmp_path):
    m = manager(tmp_path)
    sid = m.store.create(URL, "vid", "fake", False, "bloomberg-live")
    m.store.update(sid, status="live", started_at=1_765_000_000.0)
    m.store.append(sid, segs(3))
    fiber = Fiber()
    pusher = Pusher(m, fiber, "light")
    pusher.tick()
    s = fiber.requests[0]["sessions"][0]
    assert (s["id"], s["source_id"], s["video_id"], s["started_at"], s["model"]) == (sid, "bloomberg-live", "vid", "2025-12-06T05:46:40+00:00", "fake")
    assert fiber.requests[0]["host"] == {"profile": "light", "device": "cpu", "asr": "fake", "diarization": None,
                                         "active_sessions": 0, "capacity": None, "rtf": None}
    assert sent(fiber) == [("live", [1, 2, 3])]
    assert m.store.get(sid).acked_seq == 3

    m.store.append(sid, segs(2))
    fiber.down = True
    waits = []

    def wait(seconds):
        waits.append(seconds)
        fiber.down = False

    pusher.run(0.01, SimpleNamespace(is_set=lambda: len(waits) == 2, wait=wait))
    assert len(fiber.requests) == 2
    assert sent(fiber) == [("live", [4, 5])]
    pusher.tick()
    assert sent(fiber) == [("live", [])]
    assert m.store.get(sid).acked_seq == 5


def test_a_final_status_is_withheld_until_the_request_that_carries_the_last_segment(tmp_path, monkeypatch):
    monkeypatch.setattr("fiber_speech.push.BATCH", 2)
    m = manager(tmp_path)
    sid = m.store.create(URL, "vid", "fake", False, "bloomberg-live")
    m.store.append(sid, segs(3))
    m.store.update(sid, status="stopped")
    fiber = Fiber()
    pusher = Pusher(m, fiber, "light")
    pusher.tick()
    pusher.tick()
    pusher.tick()
    assert [sent(fiber, i) for i in range(3)] == [[("live", [1, 2])], [("stopped", [3])], []]


def test_a_final_status_is_resent_when_fiber_did_not_ack_it(tmp_path):
    m = manager(tmp_path)
    sid = m.store.create(URL, "vid", "fake", False, "gone")
    m.store.update(sid, status="error", error="boom")
    fiber = Fiber()
    pusher = Pusher(m, lambda body: {**fiber(body), "acked": {}}, "light")
    pusher.tick()
    pusher.tick()
    assert [sent(fiber, i) for i in range(2)] == [[("error", [])], [("error", [])]]


def test_sources_start_in_fiber_order_and_a_full_gpu_stops_the_lower_tiers(tmp_path):
    m = manager(tmp_path)
    tried = []

    def start(url, source_id):
        tried.append(source_id)
        if source_id == "quiet":
            raise ValueError(f"{url} is not live: not_live")
        if source_id == "blocked":
            raise ValueError(f"{url} is blocked in this region")
        if source_id == "busy":
            raise Full("1 sessions use the GPU; measured capacity is 1")
        return m.store.create(URL, "vid", "fake", False, source_id)

    m.start = start
    streams = [{"source_id": s, "url": f"https://www.youtube.com/@{s}/live"} for s in ("fed", "quiet", "blocked", "busy", "low")]
    fiber = Fiber(streams)
    pusher = Pusher(m, fiber, "light")
    pusher.tick()
    assert tried == ["fed", "quiet", "blocked", "busy"]
    pusher.tick()
    assert fiber.requests[1]["refused"] == [
        {"source_id": "quiet", "reason": "not_live", "message": "https://www.youtube.com/@quiet/live is not live: not_live"},
        {"source_id": "blocked", "reason": "error", "message": "https://www.youtube.com/@blocked/live is blocked in this region"},
        {"source_id": "busy", "reason": "full", "message": "1 sessions use the GPU; measured capacity is 1"},
    ]
    assert [s["source_id"] for s in fiber.requests[1]["sessions"]] == ["fed"]


def test_an_idle_source_is_probed_at_most_once_a_minute_and_a_running_one_never(tmp_path):
    now = [0.0]
    m = manager(tmp_path)
    tried = []

    def start(url, source_id):
        tried.append(source_id)
        raise ValueError(f"{url} is not live: not_live")

    m.start = start
    m.store.update(m.store.create(URL, "vid", "fake", False, "running"), status="live")
    fiber = Fiber([{"source_id": s, "url": f"https://www.youtube.com/@{s}/live"} for s in ("running", "quiet")])
    pusher = Pusher(m, fiber, "light", clock=lambda: now[0])
    for t in (0, 5, 59, 60, 61, 119.9, 120):
        now[0] = t
        pusher.tick()
    assert tried == ["quiet", "quiet", "quiet"]


def test_fiber_stop_list_stops_the_session_and_its_stop_is_reported_with_its_last_segment(tmp_path):
    m = manager(tmp_path)
    sid = m.start(URL, "bloomberg-live")
    wait_for(lambda: m.store.get(sid).last_seq >= 3)
    fiber = Fiber(stop=[sid, "unknown-remote-id"])
    pusher = Pusher(m, fiber, "light")
    pusher.tick()
    wait_for(lambda: m.store.get(sid).status == "stopped")
    fiber.stop = []
    while m.store.undelivered():
        pusher.tick()
    s = m.store.get(sid)
    last = fiber.requests[-1]["sessions"][0]
    assert (last["status"], last["segments"][-1]["seq"] if last["segments"] else s.acked_seq) == ("stopped", s.last_seq)
    assert sorted(fiber.stored[sid]) == list(range(1, s.last_seq + 1))
    m.shutdown()


def test_an_old_store_gains_the_push_columns_and_its_unattributed_sessions_stop(tmp_path):
    path = str(tmp_path / "old.sqlite")
    db = sqlite3.connect(path)
    db.executescript("""
      create table sessions (id text primary key, url text not null, video_id text not null, status text not null,
        error text, started_at real, model text not null, diarization integer not null, created_at real not null);
      insert into sessions values ('a', 'u', 'v', 'live', null, 1.0, 'm', 0, 1.0), ('b', 'u', 'v', 'stopped', null, 1.0, 'm', 0, 1.0);
    """)
    db.commit()
    db.close()
    store = Store(path)
    assert [(s.status, s.source_id, s.acked_seq) for s in map(store.get, "ab")] == [("stopped", None, 0), ("stopped", None, 0)]
    assert store.active() == [] and store.undelivered() == []
    Store(path)


def test_a_restart_resumes_live_sessions_on_the_same_clock_and_cursor(tmp_path):
    m = manager(tmp_path)
    sid = m.start(URL, "bloomberg-live")
    before = wait_for(lambda: (s := m.store.get(sid)).last_seq >= 3 and s)
    m.shutdown()
    m = manager(tmp_path)
    m.resume()
    after = wait_for(lambda: (s := m.store.get(sid)).last_seq >= before.last_seq + 3 and s)
    assert (after.status, after.started_at, after.source_id) == ("live", before.started_at, "bloomberg-live")
    segments = m.store.segments(sid, 0, 500)
    assert [g["seq"] for g in segments] == list(range(1, len(segments) + 1))
    assert all(a["t1"] <= b["t0"] + 1e-6 for a, b in zip(segments, segments[1:]))
    m.shutdown()


def test_sessions_are_admitted_only_while_the_measured_gpu_load_leaves_room(tmp_path):
    m = manager(tmp_path, probe=lambda url: url.split("@")[1].split("/")[0], rtf=0.25)
    start = lambda i: m.start(f"https://www.youtube.com/@c{i}/live", f"c{i}")
    first = start(0)
    try:
        start(1)
        raise AssertionError("admitted before any chunk was measured")
    except Full as err:
        assert str(err) == "1 sessions use the GPU; measured capacity is None"
    wait_for(lambda: m.rtf() is not None)
    for i in (1, 2):
        start(i)
    try:
        start(3)
        raise AssertionError("admitted past capacity")
    except Full as err:
        assert str(err) == "3 sessions use the GPU; measured capacity is 3"
    assert start(0) == first
    assert m.store.active_sources() == {"c0", "c1", "c2"}
    m.shutdown()


def test_voices_are_sent_in_label_order_with_their_latest_embedding(tmp_path):
    store = Store(str(tmp_path / "s.sqlite"))
    sid = store.create(URL, "vid", "fake", True, "x")
    store.save_voices(sid, {"S2": (np.array([0.5, 0.5]), 1), "S1": (np.ones(4), 3)})
    store.save_voices(sid, {"S1": (np.ones(4) * 2, 4)})
    assert store.voices(sid) == [{"speaker": "S1", "n": 4, "embedding": [2.0, 2.0, 2.0, 2.0]},
                                 {"speaker": "S2", "n": 1, "embedding": [0.5, 0.5]}]


def test_a_profile_sets_every_model_flag_and_a_flag_overrides_its_one_setting():
    a = parse_args(["--profile", "balanced"])
    assert (a.device, a.asr_model, a.compute_type, a.diarize, a.diarize_window_s, a.sync_s) == ("cuda", "large-v3-turbo", "int8_float16", True, 60.0, 5.0)
    a = parse_args(["--profile", "light", "--no-diarize", "--asr-model", "medium"])
    assert (a.asr_model, a.compute_type, a.diarize, a.diarize_window_s) == ("medium", "int8_float16", False, 30.0)
    a = parse_args(["--no-diarize"])
    assert (a.profile, a.asr_model, a.compute_type, a.diarize) == ("max", "large-v3", "float16", False)


VIDEO_S = 0.5


def short_vod(offsets: list[float] | None = None, uploaded: float | None = 1_793_491_200.0):
    """A finished upload of VIDEO_S seconds, read without pacing; records each offset it is asked to start at."""

    def vod(url: str, offset: float):
        if offsets is not None:
            offsets.append(offset)
        left = max(0.0, VIDEO_S - offset)
        return uploaded, iter([bytes(round(BYTES_PER_S * left / 10) // 2 * 2)] * 10)

    return vod


def video_manager(tmp_path, vod=None, **kw) -> Manager:
    return Manager(Store(str(tmp_path / "s.sqlite")), FakeEngine(**kw), endless_audio, lambda url: "live", chunk_s=0.1, vod=vod or short_vod())


def upload(i: str, published_at=None) -> dict:
    return {"video_id": i, "source_id": "chan", "url": f"https://www.youtube.com/watch?v={i}", "published_at": published_at}


def test_an_upload_is_transcribed_to_its_end_and_stops_with_its_last_segment_on_the_upload_clock(tmp_path, monkeypatch):
    monkeypatch.setattr("fiber_speech.push.BATCH", 2)
    m = video_manager(tmp_path)
    fiber = Fiber()
    fiber.videos = [upload("up1")]
    pusher = Pusher(m, lambda body: {**fiber(body), "videos": fiber.videos}, "light")
    pusher.tick()
    sid = m.store.active()[0]
    wait_for(lambda: m.store.get(sid).status == "stopped")
    fiber.videos = []
    while m.store.undelivered():
        pusher.tick()
    first = next(r["sessions"][0] for r in fiber.requests if r["sessions"])
    assert (first["kind"], first["source_id"], first["video_id"], first["started_at"]) == ("video", "chan", "up1", "2026-11-01T00:00:00+00:00")
    statuses = [s["status"] for r in fiber.requests for s in r["sessions"]]
    assert statuses[-1] == "stopped" and set(statuses[:-1]) <= {"starting", "live"}
    assert fiber.requests[-1]["sessions"][0]["segments"][-1]["seq"] == 5
    assert [(round(g["t0"], 3), round(g["t1"], 3)) for g in fiber.stored[sid].values()] == [(0.0, 0.1), (0.1, 0.2), (0.2, 0.3), (0.3, 0.4), (0.4, 0.5)]


def test_the_upload_time_beats_fibers_listing_guess_which_is_the_fallback(tmp_path):
    m = video_manager(tmp_path)
    sid = m.start("https://www.youtube.com/watch?v=up1", "chan", video_id="up1", started_at=1_765_000_000.0)
    wait_for(lambda: m.store.get(sid).status == "stopped")
    assert (m.store.get(sid).kind, m.store.get(sid).started_at) == ("video", 1_793_491_200.0)
    (tmp_path / "b").mkdir()
    m = video_manager(tmp_path / "b", vod=short_vod(uploaded=None))
    sid = m.start("https://www.youtube.com/watch?v=up1", "chan", video_id="up1", started_at=1_765_000_000.0)
    wait_for(lambda: m.store.get(sid).status == "stopped")
    assert m.store.get(sid).started_at == 1_765_000_000.0


def test_one_upload_runs_at_a_time_after_the_live_streams_and_none_while_a_stream_waits_for_room(tmp_path):
    m = video_manager(tmp_path)
    started = []

    def start(url, source_id, video_id=None, started_at=None):
        if video_id is None:
            raise Full("1 sessions use the GPU; measured capacity is 1")
        started.append((video_id, started_at))
        return m.store.create(url, video_id, "fake", False, source_id, "video", started_at)

    m.start = start
    live = [{"source_id": "fed", "url": "https://www.youtube.com/@fed/live"}]
    pusher = Pusher(m, Fiber(), "light", clock=lambda: 0.0)
    pusher.reconcile(live, [upload("a"), upload("b")])
    assert started == []
    pusher.reconcile([], [upload("a", "2026-11-01T00:00:00+00:00"), upload("b")])
    pusher.reconcile([], [upload("a"), upload("b")])
    assert started == [("a", 1_793_491_200.0)]
    pusher.max_videos = 2
    pusher.reconcile([], [upload("a"), upload("b")])
    assert started == [("a", 1_793_491_200.0), ("b", None)]


def test_an_upload_already_run_is_not_started_again_until_fiber_acks_its_failure(tmp_path):
    m = video_manager(tmp_path)
    pusher = Pusher(m, Fiber(), "light")
    done = m.store.create("u", "done", "fake", False, "chan", "video")
    m.store.update(done, status="stopped", delivered=1)
    failed = m.store.create("u", "failed", "fake", False, "chan", "video")
    m.store.update(failed, status="error")
    pusher.max_videos = 5
    pusher.reconcile([], [upload("done"), upload("failed")])
    assert m.store.active_videos() == 0
    m.store.update(failed, delivered=1)
    pusher.reconcile([], [upload("done"), upload("failed")])
    wait_for(lambda: [s for s in m.store.active() + m.store.undelivered() if m.store.get(s).video_id == "failed" and s != failed])
    m.shutdown()


def test_a_restarted_box_resumes_an_upload_at_its_last_segment_and_a_user_stop_fails_it(tmp_path):
    offsets = []
    m = video_manager(tmp_path, vod=short_vod(offsets))
    sid = m.store.create("https://www.youtube.com/watch?v=up1", "up1", "fake", False, "chan", "video")
    m.store.append(sid, [Segment(0.0, 0.2, "before the restart")])
    m.store.update(sid, status="live", started_at=1.0)
    m.resume()
    wait_for(lambda: m.store.get(sid).status == "stopped")
    s = m.store.get(sid)
    assert (offsets, s.started_at, round(s.last_t1, 3)) == ([0.2], 1.0, 0.5)
    assert [round(g["t0"], 3) for g in m.store.segments(sid, 0, 500)] == [0.0, 0.2, 0.3, 0.4]

    def endless_vod(url, offset):
        return None, endless_audio(url)

    m = video_manager(tmp_path, vod=endless_vod)
    sid = m.start("https://www.youtube.com/watch?v=up2", "chan", video_id="up2")
    wait_for(lambda: m.store.get(sid).last_seq >= 2)
    m.stop(sid)
    wait_for(lambda: m.store.get(sid).status == "error")
    assert m.store.get(sid).error == "stopped before the end of up2"
