import re
from typing import NamedTuple

import numpy as np

from .store import Segment

NOISE = re.compile(r"\[[^\]]*\]|\([^)]*\)|[♪♫]")


class Word(NamedTuple):
    t0: float
    t1: float
    text: str


def clean(text: str) -> str:
    """Drops cue tags like [Music] or (applause); text with no words left becomes empty."""
    stripped = " ".join(NOISE.sub(" ", text).split())
    return stripped if re.search(r"\w", stripped) else ""


def place(chunk_t0: float, chunk_s: float, raw: list[list[Word]]) -> list[list[Word]]:
    """Moves chunk-relative words onto the stream clock and keeps only segments with speech."""
    placed = []
    for words in raw:
        if not clean("".join(w.text for w in words)):
            continue
        kept = [Word(chunk_t0 + min(w.t0, chunk_s), chunk_t0 + min(max(w.t1, w.t0), chunk_s), w.text) for w in words if clean(w.text)]
        if kept:
            placed.append(kept)
    return placed


def segment(words: list[Word], speaker: str | None = None) -> Segment:
    return Segment(words[0].t0, words[-1].t1, clean("".join(w.text for w in words)), speaker)


def transcribe(model, pcm: bytes) -> list[list[Word]]:
    """Chunk-relative words per whisper segment; the vad filter keeps music beds from becoming hallucinated text."""
    audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768
    segments, _ = model.transcribe(audio, language="en", word_timestamps=True, condition_on_previous_text=False, vad_filter=True)
    return [[Word(w.start, w.end, w.word) for w in s.words or []] for s in segments]
