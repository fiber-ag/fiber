import os
import threading
import time
from collections.abc import Callable

import numpy as np

from .asr import Word, place, segment, transcribe
from .feed import RATE, Chunk
from .speakers import Registry, Turn, split_by_speaker, word_speakers
from .store import Segment

DIARIZATION_MODEL = "pyannote/speaker-diarization-3.1"

Diarize = Callable[[np.ndarray], tuple[list[Turn], dict[str, np.ndarray]]]


class Transcriber:
    """One session's ASR and diarization state: the rolling diarization window and its speaker registry.

    compute is the seconds this session has held the GPU, without the time spent waiting for other sessions.
    """

    def __init__(self, asr: Callable[[bytes], list[list[Word]]], diarize: Diarize | None, threshold: float, window_s: float):
        self.asr, self.diarize, self.window = asr, diarize, int(window_s * RATE)
        self.compute = 0.0
        self.registry = Registry(threshold)
        self.audio = np.zeros(0, dtype=np.float32)
        self.audio_t0 = 0.0

    def voices(self) -> dict[str, tuple[np.ndarray, int]]:
        return self.registry.snapshot()

    def process(self, chunk: Chunk) -> list[Segment]:
        spoken = place(chunk.t0, chunk.seconds, self.asr(chunk.pcm))
        if self.diarize is None:
            return [segment(words) for words in spoken]
        turns = self.turns(chunk)
        return [part for words in spoken for part in split_by_speaker(words, word_speakers(words, turns))]

    def turns(self, chunk: Chunk) -> list[Turn]:
        """Diarizes the last window_s of contiguous audio, so a speaker heard before this chunk keeps context."""
        if abs(chunk.t0 - (self.audio_t0 + len(self.audio) / RATE)) > 0.5:
            self.audio, self.audio_t0 = np.zeros(0, dtype=np.float32), chunk.t0
        self.audio = np.concatenate([self.audio, np.frombuffer(chunk.pcm, dtype=np.int16).astype(np.float32) / 32768])
        if (drop := len(self.audio) - self.window) > 0:
            self.audio, self.audio_t0 = self.audio[drop:], self.audio_t0 + drop / RATE
        local, embeddings = self.diarize(self.audio)
        names = self.registry.assign(embeddings)
        return [Turn(self.audio_t0 + t.t0, self.audio_t0 + t.t1, names[t.speaker]) for t in local if t.speaker in names]


class Diarizer:
    def __init__(self, device: str, token: str):
        import torch
        from pyannote.audio import Pipeline

        from pyannote.audio.core.task import Problem, Resolution, Specifications
        from torch.torch_version import TorchVersion

        self.torch = torch
        # torch >= 2.6 loads checkpoints weights-only; pyannote 3.x checkpoints also pickle these classes.
        with torch.serialization.safe_globals([TorchVersion, Specifications, Problem, Resolution]):
            self.pipeline = Pipeline.from_pretrained(DIARIZATION_MODEL, use_auth_token=token)
        if self.pipeline is None:
            raise RuntimeError(f"could not load {DIARIZATION_MODEL}: accept its terms on huggingface.co with the HF_TOKEN account")
        self.pipeline.to(torch.device(device))

    def __call__(self, audio: np.ndarray) -> tuple[list[Turn], dict[str, np.ndarray]]:
        waveform = self.torch.from_numpy(audio).unsqueeze(0)
        annotation, centroids = self.pipeline({"waveform": waveform, "sample_rate": RATE}, return_embeddings=True)
        turns = [Turn(s.start, s.end, label) for s, _, label in annotation.itertracks(yield_label=True)]
        return turns, dict(zip(annotation.labels(), centroids))


class Engine:
    """The loaded models, shared by every session. One lock serialises GPU work across sessions."""

    def __init__(self, device: str, asr_model: str, compute_type: str, diarize: bool, threshold: float = 0.7, window_s: float = 60.0):
        from faster_whisper import WhisperModel

        token = os.environ.get("HF_TOKEN")
        if diarize and not token:
            raise SystemExit(f"HF_TOKEN is not set: diarization needs it for the gated {DIARIZATION_MODEL} (or pass --no-diarize)")
        self.device, self.compute_type, self.threshold, self.window_s = device, compute_type, threshold, window_s
        self.model = f"faster-whisper {asr_model} {compute_type}"
        print(f"loading {self.model} on {device} (first run downloads ~3 GB)", flush=True)
        self.whisper = WhisperModel(asr_model, device=device, compute_type=compute_type)
        if diarize:
            print(f"loading {DIARIZATION_MODEL}", flush=True)
        self.diarizer = Diarizer(device, token) if diarize else None
        self.diarization = diarize
        self.lock = threading.Lock()

    def info(self) -> dict:
        import ctranslate2

        return {
            "device": self.device,
            "cuda": ctranslate2.get_cuda_device_count() > 0,
            "models": {"asr": self.model, "diarization": DIARIZATION_MODEL if self.diarizer else None},
        }

    def open(self, voices: dict[str, tuple[np.ndarray, int]] | None = None) -> Transcriber:
        def on_gpu(work: Callable, *args):
            with self.lock:
                tic = time.perf_counter()
                try:
                    return work(*args)
                finally:
                    t.compute += time.perf_counter() - tic

        t = Transcriber(lambda pcm: on_gpu(transcribe, self.whisper, pcm),
                        (lambda audio: on_gpu(self.diarizer, audio)) if self.diarizer else None, self.threshold, self.window_s)
        t.registry.restore(voices or {})
        return t
