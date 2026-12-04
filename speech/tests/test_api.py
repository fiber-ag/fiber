import time
from types import SimpleNamespace

from fastapi.testclient import TestClient

from fiber_speech.app import create_app
from fiber_speech.feed import BYTES_PER_S, StreamEnded
from fiber_speech.sessions import Manager
from fiber_speech.store import Segment, Store

TOKEN = "test-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}
URL = "https://www.youtube.com/watch?v=vid"


class FakeEngine:
    model = "fake"
    diarization = False

    def info(self) -> dict:
        return {"device": "cpu", "cuda": False, "models": {"asr": "fake", "diarization": None}}

    def open(self):
        return SimpleNamespace(process=lambda c: [Segment(c.t0, c.t0 + c.seconds, f"chunk at {c.t0:.1f}", "S1")])


def endless_audio(url: str):
    while True:
        time.sleep(0.005)
        yield b"\x00\x00" * (BYTES_PER_S // 20)


def service(path: str) -> tuple[Manager, TestClient]:
    manager = Manager(Store(path), FakeEngine(), endless_audio, lambda url: "vid", chunk_s=0.1)
    manager.resume()
    return manager, TestClient(create_app(manager, TOKEN))


def wait_for(predicate, timeout: float = 5.0):
    deadline = time.monotonic() + timeout
    while not (value := predicate()):
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.02)
    return value


def page_all(client: TestClient, sid: str, after: int = 0, limit: int = 3) -> list[dict]:
    out = []
    while page := client.get(f"/sessions/{sid}/segments", params={"after": after, "limit": limit}, headers=AUTH).json():
        assert len(page) <= limit
        out += page
        after = page[-1]["seq"]
    return out


def test_every_endpoint_but_health_needs_the_bearer_token(tmp_path):
    manager, client = service(str(tmp_path / "s.sqlite"))
    health = client.get("/health")
    assert (health.status_code, health.json()) == (200, {"device": "cpu", "cuda": False, "models": {"asr": "fake", "diarization": None}, "active_sessions": 0})
    assert TOKEN not in health.text
    for headers in ({}, {"Authorization": "Bearer wrong"}, {"Authorization": TOKEN}):
        assert client.post("/sessions", json={"url": URL}, headers=headers).status_code == 401
        assert client.get("/sessions/x", headers=headers).status_code == 401
        assert client.get("/sessions/x/segments", headers=headers).status_code == 401
        assert client.post("/sessions/x/stop", headers=headers).status_code == 401
    assert client.get("/sessions/x", headers=AUTH).status_code == 404
    manager.shutdown()


def test_segments_page_by_cursor_and_a_stop_is_final(tmp_path):
    manager, client = service(str(tmp_path / "s.sqlite"))
    sid = client.post("/sessions", json={"url": URL, "start": "live_edge"}, headers=AUTH).json()["id"]
    assert client.post("/sessions", json={"url": URL}, headers=AUTH).json()["id"] == sid
    wait_for(lambda: client.get(f"/sessions/{sid}", headers=AUTH).json()["last_seq"] >= 7)
    client.post(f"/sessions/{sid}/stop", headers=AUTH)
    s = wait_for(lambda: (r := client.get(f"/sessions/{sid}", headers=AUTH).json())["status"] == "stopped" and r)
    assert (s["url"], s["video_id"], s["model"], s["diarization"], s["error"]) == (URL, "vid", "fake", False, None)
    assert s["started_at"].endswith("+00:00")

    segments = page_all(client, sid)
    assert [g["seq"] for g in segments] == list(range(1, s["last_seq"] + 1))
    assert [round(g["t0"], 1) for g in segments[:3]] == [0.0, 0.1, 0.2]
    assert segments[0]["speaker"] == "S1"
    assert page_all(client, sid, after=s["last_seq"]) == []
    time.sleep(0.2)
    assert client.get(f"/sessions/{sid}", headers=AUTH).json()["last_seq"] == s["last_seq"]
    manager.shutdown()


def test_a_restart_resumes_live_sessions_on_the_same_clock_and_cursor(tmp_path):
    path = str(tmp_path / "s.sqlite")
    manager, client = service(path)
    sid = client.post("/sessions", json={"url": URL}, headers=AUTH).json()["id"]
    wait_for(lambda: client.get(f"/sessions/{sid}", headers=AUTH).json()["last_seq"] >= 3)
    manager.shutdown()
    before = client.get(f"/sessions/{sid}", headers=AUTH).json()
    assert before["status"] == "live"

    manager, client = service(path)
    after = wait_for(lambda: (r := client.get(f"/sessions/{sid}", headers=AUTH).json())["last_seq"] >= before["last_seq"] + 3 and r)
    assert (after["status"], after["started_at"]) == ("live", before["started_at"])
    segments = page_all(client, sid, limit=500)
    assert [g["seq"] for g in segments] == list(range(1, len(segments) + 1))
    assert all(a["t1"] <= b["t0"] + 1e-6 for a, b in zip(segments, segments[1:]))
    manager.shutdown()


def test_a_channel_live_url_and_its_watch_url_share_one_session_and_an_ended_broadcast_stops_it(tmp_path):
    live = {"vid": True}

    def probe(url: str) -> str:
        if url.endswith("/@quiet/live"):
            raise ValueError(f"{url} is not live: not_live")
        return "vid"

    def broadcast(url: str):
        assert url == URL
        if not live["vid"]:
            raise StreamEnded("was_live")
        for _ in range(10):
            yield b"\x00\x00" * (BYTES_PER_S // 20)
        live["vid"] = False

    manager = Manager(Store(str(tmp_path / "s.sqlite")), FakeEngine(), broadcast, probe, chunk_s=0.1)
    client = TestClient(create_app(manager, TOKEN))
    not_live = client.post("/sessions", json={"url": "https://www.youtube.com/@quiet/live"}, headers=AUTH)
    assert (not_live.status_code, not_live.json()) == (400, {"detail": "https://www.youtube.com/@quiet/live is not live: not_live"})
    sid = client.post("/sessions", json={"url": "https://www.youtube.com/@loud/live"}, headers=AUTH).json()["id"]
    assert client.post("/sessions", json={"url": URL}, headers=AUTH).json()["id"] == sid
    s = wait_for(lambda: (r := client.get(f"/sessions/{sid}", headers=AUTH).json())["status"] == "stopped" and r)
    assert (s["url"], s["video_id"], s["error"], s["last_seq"]) == (URL, "vid", None, 10)
    manager.shutdown()
