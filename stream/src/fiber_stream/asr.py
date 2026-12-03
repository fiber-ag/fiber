import re
from typing import NamedTuple

import numpy as np

DEFAULT_MODEL = "mlx-community/whisper-large-v3-turbo"

NOISE = re.compile(r"\[[^\]]*\]|\([^)]*\)|[♪♫]")


class Segment(NamedTuple):
    t0: float
    t1: float
    text: str


def clean(text: str) -> str:
    """Drops cue tags like [Music] or (applause); a segment with no words left becomes empty."""
    stripped = " ".join(NOISE.sub(" ", text).split())
    return stripped if re.search(r"\w", stripped) else ""


def place(chunk_t0: float, chunk_s: float, raw: list[Segment]) -> list[Segment]:
    """Moves chunk-relative segments onto the stream clock and keeps only ones with speech."""
    placed = []
    for s in raw:
        text = clean(s.text)
        if text:
            placed.append(Segment(chunk_t0 + min(s.t0, chunk_s), chunk_t0 + min(max(s.t1, s.t0), chunk_s), text))
    return placed


def transcribe(pcm: bytes, model: str = DEFAULT_MODEL) -> list[Segment]:
    import mlx_whisper

    audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768
    out = mlx_whisper.transcribe(audio, path_or_hf_repo=model, language="en", condition_on_previous_text=False)
    return [Segment(s["start"], s["end"], s["text"]) for s in out["segments"]]
