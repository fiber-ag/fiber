import pytest
from pydantic import ValidationError

from speech.events import (
    AsrSegment,
    DiarTurns,
    DiarWindow,
    Health,
    Match,
    SessionConfig,
    SessionEnded,
    SpeakerMerged,
    SpeakerNew,
    StartMessage,
    Turn,
    Word,
    parse_event,
)


def test_start_message_needs_exactly_one_source():
    StartMessage(session_id="s1", url="https://youtube.com/watch?v=abc")
    StartMessage(session_id="s1", file="/tmp/a.wav")
    with pytest.raises(ValidationError):
        StartMessage(session_id="s1")
    with pytest.raises(ValidationError):
        StartMessage(session_id="s1", url="u", file="f")


def test_start_message_defaults_config():
    start = StartMessage(session_id="s1", url="u")
    assert start.config == SessionConfig()
    assert start.config.chunk_min_s == 5.0
    assert start.config.chunk_max_s == 15.0
    assert start.config.model == "large-v3"
    assert start.speed == 1.0


def test_parse_event_round_trips_every_type():
    events = [
        AsrSegment(t0=1.0, t1=2.5, text="hello there", words=[Word(w="hello", t0=1.0, t1=1.4, p=0.9), Word(w="there", t0=1.5, t1=2.5, p=0.8)]),
        Health(t=10.0, lag_s=3.2, gpu_ms_asr=800.0, buffer_s=2.0),
        SessionEnded(reason="source_ended"),
    ]
    for event in events:
        assert parse_event(event.model_dump_json()) == event


def test_parse_event_rejects_unknown_type():
    with pytest.raises(ValidationError):
        parse_event('{"type": "nope"}')


def test_start_message_rejects_an_unsafe_session_id():
    for unsafe in ["../x", "/etc/x"]:
        with pytest.raises(ValidationError):
            StartMessage(session_id=unsafe, url="u")
    StartMessage(session_id="3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c", url="u")


def test_session_config_has_diarization_defaults():
    config = SessionConfig()
    assert (config.diarize, config.diar_window_s, config.diar_step_s) == (True, 60.0, 10.0)
    assert (config.match_threshold, config.merge_threshold, config.merge_every_s, config.min_speech_s) == (0.6, 0.75, 120.0, 1.5)


def test_diar_turns_round_trips_on_the_wire():
    event = DiarTurns(
        window=DiarWindow(t0=0.0, t1=60.0),
        turns=[Turn(t0=1.0, t1=4.2, speaker_id="S1")],
        matches=[Match(local="SPEAKER_00", speech_s=24.9, speaker_id="S1", scores={"S1": 0.98})],
        gpu_ms=1612.3,
    )
    text = event.model_dump_json()
    assert '"type":"diar.turns"' in text and '"new":false' in text
    assert parse_event(text) == event


def test_speaker_events_round_trip():
    for event in (SpeakerNew(speaker_id="S3", first_seen_t=31.2), SpeakerMerged(speaker_id="S5", into="S2", score=0.81)):
        assert parse_event(event.model_dump_json()) == event


def test_health_defaults_gpu_ms_diar_to_zero():
    assert Health(t=1.0, lag_s=0.0, gpu_ms_asr=1.0, buffer_s=0.0).gpu_ms_diar == 0.0


def test_a_skipped_local_has_no_speaker():
    match = Match(local="SPEAKER_02", speech_s=0.4, speaker_id=None, scores={})
    assert parse_event(DiarTurns(window=DiarWindow(t0=0, t1=10), turns=[], matches=[match], gpu_ms=1).model_dump_json()).matches[0].speaker_id is None


def test_start_message_defaults_behave_as_before():
    m = StartMessage.model_validate({"session_id": "a", "url": "https://youtu.be/x"})
    assert (m.start_at, m.stop_at, m.registry_from, m.speaker_floor, m.max_speed, m.record) == (0.0, None, None, 0, None, True)


def test_stop_at_must_be_after_start_at():
    with pytest.raises(ValidationError):
        StartMessage.model_validate({"session_id": "a", "url": "u", "start_at": 60, "stop_at": 60})


def test_registry_from_cannot_name_a_path():
    with pytest.raises(ValidationError):
        StartMessage.model_validate({"session_id": "a", "url": "u", "registry_from": "../x"})


def test_whole_mode_fields_default_to_the_live_shape():
    from speech.events import Media, SessionStarted

    assert SessionConfig().diar_mode == "rolling"
    assert SessionConfig(diar_mode="whole").diar_mode == "whole"
    with pytest.raises(ValidationError):
        SessionConfig(diar_mode="twice")
    health = Health(t=1.0, lag_s=0.0, gpu_ms_asr=0.0, buffer_s=0.0)
    assert (health.phase, health.duration_s) == ("reading", None)
    started = parse_event('{"type":"session.started","session_id":"s","started_at":"x","source":{},"models":{},"config":{}}')
    assert isinstance(started, SessionStarted) and started.media is None
    assert Media().chapters == [] and Media().tags == []
