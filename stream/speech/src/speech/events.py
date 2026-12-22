"""Every message that crosses the socket, in both directions. The backend mirrors these in zod."""

from typing import Annotated, Literal, Union

from pydantic import BaseModel, Field, TypeAdapter, model_validator


class Region(BaseModel):
    """A rectangle in fractions of the whole frame; the default is the lower-third band where name captions sit."""

    x0: float = 0.0
    y0: float = 0.55
    x1: float = 1.0
    y1: float = 0.875

    @model_validator(mode="after")
    def ordered(self) -> "Region":
        if not (0 <= self.x0 < self.x1 <= 1 and 0 <= self.y0 < self.y1 <= 1):
            raise ValueError("need 0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1")
        return self


class SessionConfig(BaseModel):
    chunk_min_s: float = 5.0
    chunk_max_s: float = 15.0
    silence_s: float = 0.5
    # A fast talker leaves no silent half-second: at chunk_max_s the cut goes to the quietest moment of the last
    # cut_search_s, each chunk is transcribed with chunk_overlap_s of the audio before it, and its last
    # chunk_holdback_s of words are taken from the next chunk instead. All three at 0 is the cutter before 2026-12.
    cut_search_s: float = Field(5.0, ge=0)
    chunk_overlap_s: float = Field(2.0, ge=0)
    chunk_holdback_s: float = Field(1.0, ge=0)
    model: str = "large-v3"
    language: str = "en"
    # How each chunk is read (asr.ReadOptions). The defaults read as before 2026-12-22; a recording can ask for a style
    # prompt and for chunks with unread speech to be read again.
    asr_prompt: str | None = None
    asr_vad: bool = True
    asr_gap_s: float | None = Field(None, gt=0)
    # Diarization. Thresholds live here so a replay can change them without a deploy.
    diarize: bool = True
    diar_window_s: float = 60.0
    diar_step_s: float = 10.0
    match_threshold: float = 0.6
    merge_threshold: float = 0.75
    merge_every_s: float = 120.0
    min_speech_s: float = 1.5
    # 'rolling' labels speakers as the audio arrives, a window every diar_step_s: what a live stream needs. 'whole' is
    # for a recording: nothing is labelled while it is read, then the whole file goes through the diarizer once.
    diar_mode: Literal["rolling", "whole"] = "rolling"
    # Captions: frames of the caption region whose text changed, for naming speakers.
    captions: bool = True
    # A live stream is read from its live edge only, never from the broadcast's first second: stream time 0 is the first
    # sample read and started_at is the wall-clock time of that sample. A recording ignores it.
    live_edge: bool = False
    caption_every_s: float = Field(default=1.0, gt=0)
    caption_region: Region = Region()
    caption_masks: list[Region] = []
    caption_change: float = Field(default=0.5, ge=0, le=1)
    # Cards: the whole picture is read for printed people, not only the caption band. A recording opens on a title slide
    # or a speaker card (photo, name, role) while nobody talks yet, which the caption band and its speech test miss.
    # Every picture is read for the first card_lead_s, then one every card_every_s; a picture that looks like the last
    # one read is skipped. Only with captions on, and only meant for a recording (the backend sets it for video runs).
    cards: bool = False
    card_lead_s: float = Field(default=180.0, ge=0)
    card_every_s: float = Field(default=10.0, gt=0)

    @model_validator(mode="after")
    def holdback_within_overlap(self) -> "SessionConfig":
        # The next chunk must hear the words this one holds back, or they are lost.
        if self.chunk_holdback_s > self.chunk_overlap_s:
            raise ValueError("chunk_holdback_s cannot exceed chunk_overlap_s")
        return self


class StartMessage(BaseModel):
    """The backend's first and only message: what to ingest and how."""

    # The id becomes a directory under the data root, so it must not be able to name a path.
    session_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    url: str | None = None
    file: str | None = None
    # A stored session to run again; its id becomes a path under the data root too, hence the same pattern.
    replay_of: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,64}$")
    speed: float = 1.0
    config: SessionConfig = SessionConfig()
    # Resume: stream seconds on the absolute clock (rounded down to a 0.5 s frame by speech).
    start_at: float = Field(0.0, ge=0)
    stop_at: float | None = None
    # A stored session whose speaker registry seeds this one; a path component, hence the same pattern.
    registry_from: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,64}$")
    speaker_floor: int = Field(0, ge=0)
    max_speed: float | None = Field(default=None, gt=0)
    record: bool = True

    @model_validator(mode="after")
    def check(self) -> "StartMessage":
        if sum(x is not None for x in (self.url, self.file, self.replay_of)) != 1:
            raise ValueError("exactly one of url, file or replay_of")
        if self.replay_of == self.session_id:  # it would read the recording it is appending to
            raise ValueError("replay_of cannot be the session's own id")
        if self.stop_at is not None and self.stop_at <= self.start_at:
            raise ValueError("stop_at must be after start_at")
        return self


class Word(BaseModel):
    w: str
    t0: float
    t1: float
    p: float


class Chapter(BaseModel):
    t0: float
    title: str


class Media(BaseModel):
    """What YouTube says about a video: who published it and what they wrote under it. Speakers are named with it."""

    title: str | None = None
    channel: str | None = None
    channel_id: str | None = None
    description: str | None = None
    chapters: list[Chapter] = []
    tags: list[str] = []
    # ISO UTC: when the broadcast went out, where YouTube says, else when it was uploaded.
    published_at: str | None = None
    duration_s: float | None = None


class SessionStarted(BaseModel):
    type: Literal["session.started"] = "session.started"
    session_id: str
    started_at: str
    source: dict[str, str]
    models: dict[str, str]
    config: SessionConfig
    start_at: float = 0.0  # the first sample's stream time
    broadcast_start: float | None = None  # unix seconds; live streams only
    media: Media | None = None  # a whole-mode session of a YouTube URL only


class AsrSegment(BaseModel):
    type: Literal["asr.segment"] = "asr.segment"
    t0: float
    t1: float
    text: str
    words: list[Word]


class Turn(BaseModel):
    t0: float
    t1: float
    speaker_id: str


class Match(BaseModel):
    """One local speaker of a window and how it was matched; speaker_id is None when it was skipped."""

    local: str
    speech_s: float
    speaker_id: str | None
    scores: dict[str, float]
    new: bool = False


class DiarWindow(BaseModel):
    t0: float
    t1: float


class DiarTurns(BaseModel):
    type: Literal["diar.turns"] = "diar.turns"
    window: DiarWindow
    turns: list[Turn]
    matches: list[Match]
    gpu_ms: float


class SpeakerNew(BaseModel):
    type: Literal["speaker.new"] = "speaker.new"
    speaker_id: str
    first_seen_t: float


class SpeakerMerged(BaseModel):
    """speaker_id is folded into `into` and never emitted again."""

    type: Literal["speaker.merged"] = "speaker.merged"
    speaker_id: str
    into: str
    score: float


class Voice(BaseModel):
    speaker_id: str
    n: int
    embedding: list[float]


class SpeakerVoices(BaseModel):
    """Every current speaker's voiceprint, after each merge pass: what lets Fiber know a voice in a later session."""

    type: Literal["speaker.voices"] = "speaker.voices"
    voices: list[Voice]


class Health(BaseModel):
    type: Literal["health"] = "health"
    t: float
    lag_s: float
    gpu_ms_asr: float
    gpu_ms_diar: float = 0.0
    buffer_s: float
    behind_s: float | None = None  # how far behind the live edge; None when not live
    # Whole mode: the file is being read, or the session waits its turn for the one whole-file pass, or is in it. A
    # health event goes out at least every 30 s in the last two, so the listener knows the session is alive.
    phase: Literal["reading", "waiting", "diarizing"] = "reading"
    duration_s: float | None = None  # the recording's length, when known: t / duration_s is how far the read has got


class CaptionFrame(BaseModel):
    """
    A crop of the caption region whose text changed; jpeg_b64 is the crop as base64 JPEG, and frame_b64 the whole
    picture it was cut from, when the read kept it (a live read does, a replay does not).
    """

    type: Literal["caption.frame"] = "caption.frame"
    t: float
    ocr_text: str
    jpeg_b64: str
    frame_b64: str | None = None


class CardFrame(BaseModel):
    """A whole picture whose text changed, read for printed cards; frame_b64 is the picture as base64 JPEG."""

    type: Literal["card.frame"] = "card.frame"
    t: float
    ocr_text: str
    frame_b64: str


class SessionEnded(BaseModel):
    type: Literal["session.ended"] = "session.ended"
    reason: Literal["stopped", "source_ended", "error"]
    message: str = ""


Event = Annotated[
    Union[SessionStarted, AsrSegment, DiarTurns, SpeakerNew, SpeakerMerged, SpeakerVoices, Health, CaptionFrame, CardFrame, SessionEnded],
    Field(discriminator="type"),
]

_event_adapter: TypeAdapter[Event] = TypeAdapter(Event)


def parse_event(text: str) -> Event:
    return _event_adapter.validate_json(text)
