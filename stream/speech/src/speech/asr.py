"""One chunk of audio in, words with chunk-relative times out."""

from dataclasses import dataclass
from typing import TYPE_CHECKING, Protocol

import numpy as np

from speech.events import AsrSegment, Word

if TYPE_CHECKING:
    from speech.chunker import Chunk


class Transcriber(Protocol):
    name: str

    def transcribe(self, audio: np.ndarray, prompt: str | None = None, vad: bool = True) -> list[Word]: ...


@dataclass(frozen=True)
class ReadOptions:
    """How a session's chunks are read (SessionConfig.asr_*). The defaults read as before 2026-12-22."""

    # Text Whisper takes as said just before each chunk. Each chunk is read on its own, so without it one chunk comes
    # out in capitals and the next without a stop; the prompt's casing and punctuation set the style of every chunk.
    prompt: str | None = None
    vad: bool = True
    # A chunk whose own span holds this much loud audio that no word covers is read again, without its context and
    # without VAD. None: only a reading that stopped EARLY_STOP_S or more before the chunk's end is read again.
    gap_s: float | None = None


def join_pieces(pieces: list[tuple[str, float, float, float]]) -> list[Word]:
    """
    faster-whisper's words as (text, start, end, probability). It splits at punctuation, so "U.S." comes as "U" and
    ".S." and "4.93%" as "4" and ".93%"; a piece that continues a word has no leading space. Such a piece is joined to
    the word before it. Only pieces that open on punctuation are joined: a word never starts without its space.
    """
    words: list[Word] = []
    for raw, t0, t1, p in pieces:
        text = raw.strip()
        if not text:
            continue
        if words and not raw[:1].isspace() and not text[0].isalnum():
            last = words[-1]
            words[-1] = Word(w=last.w + text, t0=last.t0, t1=max(last.t1, float(t1)), p=min(last.p, float(p)))
            continue
        words.append(Word(w=text, t0=float(t0), t1=float(t1), p=float(p)))
    return words


class WhisperTranscriber:
    """faster-whisper on CUDA. Imported lazily so tests never load torch."""

    def __init__(self, model: str = "large-v3", language: str = "en", device: str = "cuda", compute_type: str = "float16") -> None:
        # ctranslate2 loads cuBLAS lazily at the first computation and cannot find the
        # pip-installed nvidia libraries on its own; importing torch first puts them in
        # the process. Without torch, set LD_LIBRARY_PATH to nvidia/cublas/lib instead.
        try:
            import torch  # noqa: F401
        except ImportError:
            pass
        from faster_whisper import WhisperModel

        self.name = model
        self.language = language
        self._model = WhisperModel(model, device=device, compute_type=compute_type)

    def transcribe(self, audio: np.ndarray, prompt: str | None = None, vad: bool = True) -> list[Word]:
        # Each chunk is decoded on its own: conditioning on earlier text is Whisper's main
        # way into repetition loops, and chunks already break at silence. A fixed prompt is not earlier text.
        segments, _ = self._model.transcribe(
            audio,
            language=self.language,
            beam_size=5,
            word_timestamps=True,
            condition_on_previous_text=False,
            initial_prompt=prompt or None,
            vad_filter=vad,
        )
        return join_pieces([(w.word, w.start, w.end, w.probability) for s in segments for w in (s.words or [])])


class FakeTranscriber:
    name = "fake"

    def __init__(self, script: list[list[Word]]) -> None:
        self._script = list(script)
        self.calls: list[dict] = []

    def transcribe(self, audio: np.ndarray, prompt: str | None = None, vad: bool = True) -> list[Word]:
        self.calls.append({"prompt": prompt, "vad": vad})
        return self._script.pop(0) if self._script else []


def to_segment(words: list[Word], offset: float, keep: tuple[float, float] | None = None) -> AsrSegment | None:
    """Words on the stream clock; with keep, only those whose midpoint falls in [keep[0], keep[1]) (the chunk's own)."""
    shifted = [Word(w=w.w, t0=round(offset + w.t0, 3), t1=round(offset + w.t1, 3), p=w.p) for w in words]
    if keep is not None:
        shifted = [w for w in shifted if keep[0] <= (w.t0 + w.t1) / 2 < keep[1]]
    if not shifted:
        return None
    return AsrSegment(t0=shifted[0].t0, t1=shifted[-1].t1, text=" ".join(w.w for w in shifted), words=shifted)


# Whisper given audio that starts on words it has already said sometimes repeats them and stops, leaving the rest of
# the chunk unread. A transcript that ends this long before the chunk does, over audio still loud, is read again.
EARLY_STOP_S = 3.0
LOUD_SHARE = 0.5


def stopped_early(words: list[Word], whisper_t0: float, chunk: "Chunk", sample_rate: int = 16000) -> bool:
    from speech.chunker import rms_silent

    last = whisper_t0 + words[-1].t1 if words else chunk.t0
    if chunk.t1 - last < EARLY_STOP_S:
        return False
    rest = chunk.audio[max(0, int((last - chunk.t0) * sample_rate)):]
    pieces = [rest[i:i + sample_rate // 2] for i in range(0, len(rest), sample_rate // 2)]
    return bool(pieces) and sum(not rms_silent(p) for p in pieces) / len(pieces) >= LOUD_SHARE


# Whisper stretches the word before a passage it skipped over the whole passage, so a word covers at most this long.
MAX_WORD_S = 1.5


def unread_speech(words: list[Word], whisper_t0: float, chunk: "Chunk", gap_s: float, sample_rate: int = 16000) -> bool:
    """Whether the chunk's own span (from t0 to keep_to) holds gap_s or more of loud audio that no word covers."""
    from speech.chunker import rms_silent

    lo, hi = chunk.t0, min(chunk.t1, chunk.keep_to)
    covered = sorted((whisper_t0 + w.t0, min(whisper_t0 + w.t1, whisper_t0 + w.t0 + MAX_WORD_S)) for w in words)
    gaps: list[tuple[float, float]] = []
    at = lo
    for a, b in covered:
        if a > at:
            gaps.append((at, min(a, hi)))
        at = max(at, b)
        if at >= hi:
            break
    if at < hi:
        gaps.append((at, hi))
    half = sample_rate // 2
    for a, b in gaps:
        if b - a < gap_s:
            continue
        rest = chunk.audio[max(0, int((a - chunk.t0) * sample_rate)):max(0, int((b - chunk.t0) * sample_rate))]
        pieces = [rest[i:i + half] for i in range(0, len(rest), half)]
        if pieces and sum(not rms_silent(p) for p in pieces) / len(pieces) >= LOUD_SHARE:
            return True
    return False


def read_chunk(transcriber: Transcriber, chunk: "Chunk", opts: ReadOptions = ReadOptions()) -> AsrSegment | None:
    """
    The chunk's own words: Whisper hears the context and the chunk, and keeps what lies in [keep_from, keep_to).
    When it stopped early, or (with opts.gap_s) left loud audio without words, the chunk is read again without the
    context; the held-back words before t0 come from the first reading and the rest from whichever reading found more.
    """
    keep = (chunk.keep_from, chunk.keep_to)
    words = transcriber.transcribe(chunk.whisper_audio, prompt=opts.prompt, vad=opts.vad)
    first = to_segment(words, chunk.whisper_t0, keep=keep)
    early = len(chunk.context) > 0 and stopped_early(words, chunk.whisper_t0, chunk)
    gaps = opts.gap_s is not None and unread_speech(words, chunk.whisper_t0, chunk, opts.gap_s)
    if not early and not gaps:
        return first
    held = [w for w in (first.words if first else []) if (w.t0 + w.t1) / 2 < chunk.t0]
    own = [w for w in (first.words if first else []) if (w.t0 + w.t1) / 2 >= chunk.t0]
    # VAD can cut speech under music; a reading for gaps goes without it, Whisper's own no-speech test still applies.
    again_vad = opts.vad if opts.gap_s is None else False
    again = to_segment(transcriber.transcribe(chunk.audio, prompt=opts.prompt, vad=again_vad), chunk.t0, keep=(chunk.t0, chunk.keep_to))
    if again is not None and len(again.words) > len(own):
        own = again.words
    merged = held + own
    if not merged:
        return None
    return AsrSegment(t0=merged[0].t0, t1=merged[-1].t1, text=" ".join(w.w for w in merged), words=merged)


def _key(text: str) -> str:
    return "".join(ch for ch in text.lower() if ch.isalnum())


JOIN_SLACK_S = 0.5


def drop_repeat(segment: AsrSegment | None, previous: list[Word]) -> AsrSegment | None:
    """
    Two readings can time one word either side of a boundary, so it would be said twice. Words that open this segment,
    repeat the words that closed the previous one (up to three) and start before those ended (plus slack) are dropped.
    """
    if segment is None or not previous:
        return segment
    words = segment.words
    for n in range(min(3, len(previous), len(words)), 0, -1):
        tail, head = previous[-n:], words[:n]
        if [_key(w.w) for w in tail] == [_key(w.w) for w in head] and head[0].t0 < tail[-1].t1 + JOIN_SLACK_S:
            words = words[n:]
            break
    if not words:
        return None
    if len(words) == len(segment.words):
        return segment
    return AsrSegment(t0=words[0].t0, t1=words[-1].t1, text=" ".join(w.w for w in words), words=words)
