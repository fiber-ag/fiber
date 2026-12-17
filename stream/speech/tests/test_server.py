import shutil
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from speech.asr import FakeTranscriber
from speech.diarizer import FakeDiarizer
from speech import server
from speech.events import Health, SessionEnded, Word, parse_event
from speech.server import create_app

FIXTURE = str(Path(__file__).parent / "fixtures" / "tone-3s.wav")
needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not on PATH")


def test_healthz_reports_model_state(tmp_path: Path):
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path)
    with TestClient(app) as client:
        body = client.get("/healthz").json()
        body.pop("gpu")  # torch may or may not be installed where this runs; test_healthz_reports_gpu_or_null covers it
        assert body == {"status": "ok", "model_loaded": False, "diarizer_loaded": False, "sessions": []}


def test_healthz_reports_diarizer_state(tmp_path: Path):
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path, diarizer_factory=lambda: FakeDiarizer([]))
    with TestClient(app) as client:
        body = client.get("/healthz").json()
        body.pop("gpu")  # torch may or may not be installed where this runs; test_healthz_reports_gpu_or_null covers it
        assert body == {"status": "ok", "model_loaded": False, "diarizer_loaded": False, "sessions": []}


@needs_ffmpeg
def test_websocket_session_over_a_file(tmp_path: Path):
    app = create_app(
        lambda: FakeTranscriber([[Word(w="tone", t0=0.0, t1=1.0, p=1.0)]]),
        data_root=tmp_path,
        diarizer_factory=lambda: FakeDiarizer([]),
    )
    with TestClient(app) as client, client.websocket_connect("/sessions") as ws:
        ws.send_json({"session_id": "t1", "file": FIXTURE, "speed": 0})
        events = []
        while True:
            event = parse_event(ws.receive_text())
            events.append(event)
            if event.type == "session.ended":
                break
    # The 3 s file never reaches a scheduled step; source end still diarizes it once.
    assert [e.type for e in events] == ["session.started", "asr.segment", "health", "diar.turns", "session.ended"]
    assert (events[3].window.t0, events[3].window.t1) == (0.0, 3.0)
    assert events[1].text == "tone" and events[1].t0 == 0.0
    assert events[-1].reason == "source_ended"
    assert (tmp_path / "t1" / "audio.raw").stat().st_size == 16000 * 3 * 2
    assert client.get("/healthz").json()["model_loaded"] is True
    assert client.get("/healthz").json()["diarizer_loaded"] is True


def test_websocket_rejects_a_bad_start_message(tmp_path: Path):
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path)
    with TestClient(app) as client, client.websocket_connect("/sessions") as ws:
        ws.send_json({"session_id": "t2"})
        event = parse_event(ws.receive_text())
    assert event.type == "session.ended" and event.reason == "error" and "url, file or replay_of" in event.message


@needs_ffmpeg
def test_client_disconnect_stops_the_session(tmp_path: Path):
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path)
    events_file = tmp_path / "t3" / "events.jsonl"
    with TestClient(app) as client:
        with client.websocket_connect("/sessions") as ws:
            ws.send_json({"session_id": "t3", "file": FIXTURE, "speed": 0.25})
            assert parse_event(ws.receive_text()).type == "session.started"
        last = None
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            lines = events_file.read_text().splitlines() if events_file.exists() else []
            last = parse_event(lines[-1]) if lines else None
            if last is not None and last.type == "session.ended":
                break
            time.sleep(0.1)
    assert last is not None and last.type == "session.ended" and last.reason == "stopped"


def test_start_message_takes_exactly_one_source():
    from pydantic import ValidationError
    from speech.events import StartMessage

    assert StartMessage(session_id="r1", replay_of="orig-1").replay_of == "orig-1"
    with pytest.raises(ValidationError):
        StartMessage(session_id="r1", replay_of="orig-1", url="https://x")
    with pytest.raises(ValidationError):
        StartMessage(session_id="r1", replay_of="../etc")
    with pytest.raises(ValidationError, match="own id"):
        StartMessage(session_id="r1", replay_of="r1")


def test_replay_of_a_missing_recording_is_refused(tmp_path: Path):
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path)
    with TestClient(app) as client, client.websocket_connect("/sessions") as ws:
        ws.send_json({"session_id": "r2", "replay_of": "gone", "speed": 0})
        event = parse_event(ws.receive_text())
    assert event.type == "session.ended" and event.reason == "error" and event.message == "no recording for gone"


@needs_ffmpeg
def test_replay_reads_the_original_recording(tmp_path: Path):
    app = create_app(lambda: FakeTranscriber([[Word(w="tone", t0=0.0, t1=1.0, p=1.0)]]), data_root=tmp_path)
    with TestClient(app) as client:
        with client.websocket_connect("/sessions") as ws:
            ws.send_json({"session_id": "orig", "file": FIXTURE, "speed": 0, "config": {"diarize": False}})
            while parse_event(ws.receive_text()).type != "session.ended":
                pass
        with client.websocket_connect("/sessions") as ws:
            ws.send_json({"session_id": "again", "replay_of": "orig", "speed": 0, "config": {"diarize": False}})
            events = []
            while True:
                event = parse_event(ws.receive_text())
                events.append(event)
                if event.type == "session.ended":
                    break
    assert events[-1].reason == "source_ended"
    assert (tmp_path / "again" / "audio.raw").stat().st_size == (tmp_path / "orig" / "audio.raw").stat().st_size


def test_build_source_passes_start_and_speed(tmp_path):
    from speech.events import StartMessage
    from speech.server import build_source

    youtube, _ = build_source(StartMessage(session_id="s", url="https://y/v", start_at=12.0, max_speed=3.0), tmp_path)
    assert youtube._start_s == 12.0 and youtube._max_speed == 3.0
    (tmp_path / "r").mkdir()
    (tmp_path / "r" / "audio.raw").write_bytes(b"")
    replay, _ = build_source(StartMessage(session_id="s", replay_of="r", start_at=5.0), tmp_path)
    assert replay.first_t == 5.0


@needs_ffmpeg
def test_server_resumes_labels_from_the_previous_legs_registry(tmp_path: Path):
    from speech.diarizer import LocalSpeaker
    import numpy as np

    def voice():
        return [[LocalSpeaker("SPEAKER_00", np.array([1.0, 0.0], dtype=np.float32), [(0.0, 2.0)])]]

    app = create_app(
        lambda: FakeTranscriber([]),
        data_root=tmp_path,
        diarizer_factory=lambda: FakeDiarizer(voice() * 3),
    )

    def leg(**extra):
        events = []
        with client.websocket_connect("/sessions") as ws:
            ws.send_json({"session_id": "r1", "file": FIXTURE, "speed": 0, **extra})
            while True:
                e = parse_event(ws.receive_text())
                events.append(e)
                if e.type == "session.ended":
                    return events

    with TestClient(app) as client:
        first = leg()
        assert [e.speaker_id for e in first if e.type == "speaker.new"] == ["S1"]
        assert (tmp_path / "r1" / "registry.json").exists()
        second = leg(start_at=1.0)
        turns = [e for e in second if e.type == "diar.turns"]
        assert turns and turns[0].turns[0].speaker_id == "S1"
        assert not [e for e in second if e.type == "speaker.new"]


@needs_ffmpeg
def test_a_corrupt_registry_file_gives_a_fresh_registry_with_the_floor(tmp_path: Path):
    from speech.diarizer import LocalSpeaker
    import numpy as np

    (tmp_path / "c1").mkdir()
    (tmp_path / "c1" / "registry.json").write_text("{nope")
    app = create_app(
        lambda: FakeTranscriber([]),
        data_root=tmp_path,
        diarizer_factory=lambda: FakeDiarizer([[LocalSpeaker("SPEAKER_00", np.array([1.0, 0.0], dtype=np.float32), [(0.0, 2.0)])]]),
    )
    with TestClient(app) as client, client.websocket_connect("/sessions") as ws:
        ws.send_json({"session_id": "c1", "file": FIXTURE, "speed": 0, "start_at": 1.0, "speaker_floor": 4, "record": False})
        ids = []
        while True:
            e = parse_event(ws.receive_text())
            if e.type == "speaker.new":
                ids.append(e.speaker_id)
            if e.type == "session.ended":
                break
    assert ids == ["S5"]


@needs_ffmpeg
def test_a_second_start_with_a_running_id_is_refused(tmp_path: Path):
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path)
    with TestClient(app) as client:
        with client.websocket_connect("/sessions") as first:
            first.send_json({"session_id": "dup", "file": FIXTURE, "speed": 0.25})
            assert parse_event(first.receive_text()).type == "session.started"
            assert client.get("/healthz").json()["sessions"] == ["dup"]
            size = (tmp_path / "dup" / "audio.raw").stat().st_size
            with client.websocket_connect("/sessions") as second:
                second.send_json({"session_id": "dup", "file": FIXTURE, "speed": 0})
                event = parse_event(second.receive_text())
            assert event.type == "session.ended" and event.reason == "error"
            assert event.message == "session dup is already running"
            assert (tmp_path / "dup" / "audio.raw").stat().st_size >= size
        deadline = time.monotonic() + 10
        while client.get("/healthz").json()["sessions"] and time.monotonic() < deadline:
            time.sleep(0.1)
        assert client.get("/healthz").json()["sessions"] == []


def test_healthz_lists_running_sessions(tmp_path: Path):
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path)
    with TestClient(app) as client:
        assert client.get("/healthz").json()["sessions"] == []


@needs_ffmpeg
def test_a_failed_start_does_not_leave_the_id_running(tmp_path: Path):
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path)
    with TestClient(app) as client:
        with client.websocket_connect("/sessions") as ws:
            ws.send_json({"session_id": "bad", "replay_of": "nope"})
            assert parse_event(ws.receive_text()).reason == "error"
        assert client.get("/healthz").json()["sessions"] == []


@needs_ffmpeg
def test_record_false_writes_nothing_but_the_registry(tmp_path: Path):
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path)
    with TestClient(app) as client, client.websocket_connect("/sessions") as ws:
        ws.send_json({"session_id": "nr", "file": FIXTURE, "speed": 0, "record": False})
        while parse_event(ws.receive_text()).type != "session.ended":
            pass
    files = {p.name for p in (tmp_path / "nr").glob("*")} if (tmp_path / "nr").exists() else set()
    assert files <= {"registry.json"}


def _voice_app(tmp_path: Path, n: int = 3):
    from speech.diarizer import LocalSpeaker
    import numpy as np

    def voice():
        return [[LocalSpeaker("SPEAKER_00", np.array([1.0, 0.0], dtype=np.float32), [(0.0, 2.0)])]]

    return create_app(lambda: FakeTranscriber([]), data_root=tmp_path, diarizer_factory=lambda: FakeDiarizer(voice() * n))


def _run_leg(client, **start):
    events = []
    with client.websocket_connect("/sessions") as ws:
        ws.send_json({"file": FIXTURE, "speed": 0, "record": False, **start})
        while True:
            e = parse_event(ws.receive_text())
            events.append(e)
            if e.type == "session.ended":
                return events


@needs_ffmpeg
def test_registry_from_loads_the_other_sessions_registry(tmp_path: Path):
    with TestClient(_voice_app(tmp_path)) as client:
        first = _run_leg(client, session_id="src")
        assert [e.speaker_id for e in first if e.type == "speaker.new"] == ["S1"]
        second = _run_leg(client, session_id="other", registry_from="src")
        turns = [e for e in second if e.type == "diar.turns"]
        assert turns and turns[0].turns[0].speaker_id == "S1"
        assert not [e for e in second if e.type == "speaker.new"]


@needs_ffmpeg
def test_registry_from_without_a_registry_starts_fresh_from_the_floor(tmp_path: Path):
    with TestClient(_voice_app(tmp_path)) as client:
        events = _run_leg(client, session_id="x", registry_from="ghost", speaker_floor=4)
    assert [e.speaker_id for e in events if e.type == "speaker.new"] == ["S5"]


@needs_ffmpeg
def test_an_old_registry_is_ignored_by_a_start_at_zero(tmp_path: Path):
    with TestClient(_voice_app(tmp_path)) as client:
        _run_leg(client, session_id="old", speaker_floor=3)
        events = _run_leg(client, session_id="old")
        assert [e.speaker_id for e in events if e.type == "speaker.new"] == ["S1"]
        events = _run_leg(client, session_id="old", speaker_floor=2)
        assert [e.speaker_id for e in events if e.type == "speaker.new"] == ["S3"]


def test_a_replay_of_a_session_without_frames_has_no_caption_feed(tmp_path: Path):
    from speech.events import StartMessage
    from speech.server import build_source

    (tmp_path / "old").mkdir()
    (tmp_path / "old" / "audio.raw").write_bytes(b"")
    _, feed = build_source(StartMessage(session_id="r3", replay_of="old"), tmp_path)
    assert feed is None
    (tmp_path / "old" / "frames.jsonl").write_text("")
    _, feed = build_source(StartMessage(session_id="r4", replay_of="old"), tmp_path)
    assert feed is not None and feed.take(1e9) == []


def test_healthz_reports_gpu_or_null(tmp_path: Path, monkeypatch):
    import sys
    import types

    cuda = types.SimpleNamespace(mem_get_info=lambda: (6 * 1024 * 1024 * 1024, 24 * 1024 * 1024 * 1024))
    monkeypatch.setitem(sys.modules, "torch", types.SimpleNamespace(cuda=cuda))
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path)
    with TestClient(app) as client:
        assert client.get("/healthz").json()["gpu"] == {"used_mb": 18 * 1024, "total_mb": 24 * 1024}

    def broken():
        raise RuntimeError("no cuda")

    monkeypatch.setitem(sys.modules, "torch", types.SimpleNamespace(cuda=types.SimpleNamespace(mem_get_info=broken)))
    with TestClient(app) as client:
        assert client.get("/healthz").json()["gpu"] is None
    monkeypatch.setitem(sys.modules, "torch", None)  # an import that fails
    with TestClient(app) as client:
        assert client.get("/healthz").json()["gpu"] is None


def test_probe_reports_live(tmp_path: Path):
    from speech.source import Probe

    seen = []

    def probe(url):
        seen.append(url)
        return Probe(live=True, duration_s=None, media_url="http://m", video_id="abc123", title="Earnings call")

    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path, probe=probe)
    with TestClient(app) as client:
        response = client.get("/probe", params={"url": "https://youtube.com/watch?v=abc123"})
    assert response.status_code == 200
    assert response.json() == {"live": True, "video_id": "abc123", "title": "Earnings call"}
    assert seen == ["https://youtube.com/watch?v=abc123"]


def test_probe_not_live_is_200_false(tmp_path: Path):
    from speech.source import Probe, SourceError

    def recording(url):
        return Probe(live=False, duration_s=30.0, media_url="http://m", video_id="abc123", title="Old")

    def failing(url):
        raise SourceError("yt-dlp failed")

    def crashing(url):
        raise RuntimeError("boom")

    nothing = {"live": False, "video_id": None, "title": None}
    for probe in (recording, failing, crashing):
        app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path, probe=probe)
        with TestClient(app) as client:
            response = client.get("/probe", params={"url": "https://youtube.com/watch?v=abc123"})
        assert response.status_code == 200 and response.json() == nothing

def test_probe_says_when_youtube_refused_the_lookup(tmp_path: Path):
    from speech.source import BlockedError

    def refused(url):
        raise BlockedError("Sign in to confirm you're not a bot")

    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path, probe=refused)
    with TestClient(app) as client:
        response = client.get("/probe", params={"url": "https://youtube.com/watch?v=abc123"})
    assert response.status_code == 200
    assert response.json() == {"live": False, "video_id": None, "title": None, "blocked": True}


def test_a_recording_with_cards_on_reads_its_whole_pictures_for_cards():
    from speech.events import SessionConfig, StartMessage
    from speech.server import live_captions

    class Reader:
        def read(self, rgb):
            return ""

    on = live_captions(StartMessage(session_id="c1", url="https://y/v", config=SessionConfig(cards=True, card_lead_s=60, card_every_s=5)), Reader)
    off = live_captions(StartMessage(session_id="c2", url="https://y/v"), Reader)
    try:
        assert on._cards is not None and (on._cards.lead_s, on._cards.every_s) == (60, 5)
        assert off._cards is None
    finally:
        on.close()
        off.close()


def _quiet_session(start, source, transcriber, **_):
    """A session that reports once, then says nothing for a while (a video run waiting for its captions), then ends."""
    yield Health(t=5.0, lag_s=0.0, gpu_ms_asr=0.0, buffer_s=0.0)
    time.sleep(0.5)
    yield SessionEnded(reason="source_ended")


def _events_of(app, config: dict) -> list:
    with TestClient(app) as client, client.websocket_connect("/sessions") as ws:
        ws.send_json({"session_id": "quiet", "file": FIXTURE, "config": config})
        events = []
        while True:
            event = parse_event(ws.receive_text())
            events.append(event)
            if event.type == "session.ended":
                return events


def test_a_quiet_video_run_sends_its_last_health_again(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(server, "run_session", _quiet_session)
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path, keepalive_s=0.1)
    events = _events_of(app, {"diar_mode": "whole"})
    healths = [e for e in events if e.type == "health"]
    assert len(healths) >= 3 and all(h.t == 5.0 for h in healths)
    assert events[-1].reason == "source_ended"


def test_a_video_run_quiet_past_the_limit_is_left_to_the_watchdog(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(server, "run_session", _quiet_session)
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path, keepalive_s=0.1, max_quiet_s=0.0)
    assert [e.type for e in _events_of(app, {"diar_mode": "whole"})] == ["health", "session.ended"]


def test_a_quiet_live_session_is_not_kept_alive(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(server, "run_session", _quiet_session)
    app = create_app(lambda: FakeTranscriber([]), data_root=tmp_path, keepalive_s=0.1)
    assert [e.type for e in _events_of(app, {"diar_mode": "rolling"})] == ["health", "session.ended"]
