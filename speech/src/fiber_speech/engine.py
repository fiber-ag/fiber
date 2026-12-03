import threading
from collections.abc import Callable

from .asr import Word, place, segment, transcribe
from .feed import Chunk
from .store import Segment


class Transcriber:
    def __init__(self, asr: Callable[[bytes], list[list[Word]]]):
        self.asr = asr

    def process(self, chunk: Chunk) -> list[Segment]:
        return [segment(words) for words in place(chunk.t0, chunk.seconds, self.asr(chunk.pcm))]


class Engine:
    """The loaded model, shared by every session. One lock serialises GPU work across sessions."""

    def __init__(self, device: str, asr_model: str, compute_type: str):
        from faster_whisper import WhisperModel

        self.device, self.compute_type = device, compute_type
        self.model = f"faster-whisper {asr_model} {compute_type}"
        self.whisper = WhisperModel(asr_model, device=device, compute_type=compute_type)
        self.diarization = False
        self.lock = threading.Lock()

    def info(self) -> dict:
        import ctranslate2

        return {"device": self.device, "cuda": ctranslate2.get_cuda_device_count() > 0, "models": {"asr": self.model, "diarization": None}}

    def open(self) -> Transcriber:
        def asr(pcm: bytes) -> list[list[Word]]:
            with self.lock:
                return transcribe(self.whisper, pcm)

        return Transcriber(asr)
