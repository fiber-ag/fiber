"""A window of audio in, local speakers out. The pyannote wrapper imports torch lazily so tests never do."""

from dataclasses import dataclass, field
from typing import Protocol

import numpy as np

from speech.clock import SAMPLE_RATE

DEFAULT_DIAR_MODEL = "pyannote/speaker-diarization-community-1"


@dataclass
class LocalSpeaker:
    label: str
    embedding: np.ndarray | None
    turns: list[tuple[float, float]] = field(default_factory=list)

    @property
    def speech_s(self) -> float:
        return sum(b - a for a, b in self.turns)


class Diarizer(Protocol):
    name: str

    def diarize(self, audio: np.ndarray) -> list[LocalSpeaker]: ...


class FakeDiarizer:
    name = "fake"

    def __init__(self, script: list[list[LocalSpeaker]]) -> None:
        self._script = list(script)
        self.calls: list[float] = []

    def diarize(self, audio: np.ndarray) -> list[LocalSpeaker]:
        self.calls.append(len(audio) / SAMPLE_RATE)
        return self._script.pop(0) if self._script else []


class PyannoteDiarizer:
    """pyannote's pipeline inside one window: its clustering gives the local speakers, ours links windows."""

    def __init__(self, model: str = DEFAULT_DIAR_MODEL, device: str = "cuda") -> None:
        import torch
        from pyannote.audio import Pipeline

        self.name = model
        self._torch = torch
        # Loads from the local Hugging Face cache; with HF_HUB_OFFLINE=1 no token is needed.
        pipeline = Pipeline.from_pretrained(model)
        # Some pyannote versions return None on a failed load instead of raising.
        if pipeline is None:
            raise RuntimeError(f"could not load diarization model {model}; is it in the Hugging Face cache?")
        self._pipeline = pipeline
        self._pipeline.to(torch.device(device))

    def diarize(self, audio: np.ndarray) -> list[LocalSpeaker]:
        waveform = self._torch.from_numpy(np.ascontiguousarray(audio, dtype=np.float32)).unsqueeze(0)
        out = self._pipeline({"waveform": waveform, "sample_rate": SAMPLE_RATE})
        # Embedding rows follow speaker_diarization's labels; the exclusive view has no overlap, which word assignment needs.
        labels = out.speaker_diarization.labels()
        exclusive = out.exclusive_speaker_diarization
        embeddings = out.speaker_embeddings
        speakers: list[LocalSpeaker] = []
        for i, label in enumerate(labels):
            embedding = None if embeddings is None or i >= len(embeddings) else np.asarray(embeddings[i], dtype=np.float32)
            turns = [(float(s.start), float(s.end)) for s in exclusive.label_timeline(label)] if label in exclusive.labels() else []
            speakers.append(LocalSpeaker(label, embedding, turns))
        return speakers
