"""
Cuts the audio stream into chunks Whisper can take: at silence once long enough, otherwise at the quietest moment
before the maximum. A fast talker leaves no silent half-second, so the forced cut looks for the gap between two words.

Each chunk also carries the audio just before it (context) and says which of its words are its own (keep_from to
keep_to): a word cut in two at a boundary is read whole from the next chunk, whose context covers it, and never twice.
"""

from dataclasses import dataclass, field
from typing import Callable

import numpy as np

from speech.clock import SAMPLE_RATE


def rms_silent(frame: np.ndarray, threshold: float = 0.01) -> bool:
    return float(np.sqrt(np.mean(np.square(frame)))) < threshold


@dataclass
class Chunk:
    audio: np.ndarray
    t0: float
    t1: float
    # Audio just before t0, for Whisper only; its words were given by the previous chunk, except the held-back ones.
    context: np.ndarray = field(default_factory=lambda: np.zeros(0, dtype=np.float32))
    # A word is this chunk's when its midpoint is in [keep_from, keep_to).
    keep_from: float = 0.0
    keep_to: float = float("inf")

    @property
    def whisper_audio(self) -> np.ndarray:
        return np.concatenate([self.context, self.audio]) if len(self.context) else self.audio

    @property
    def whisper_t0(self) -> float:
        return self.t0 - len(self.context) / SAMPLE_RATE


# The forced cut compares the energy of windows this long, this far apart.
GAP_WIN_S = 0.1
GAP_HOP_S = 0.02


def quietest_cut(audio: np.ndarray, search_s: float, sample_rate: int = SAMPLE_RATE) -> int:
    """The sample to cut at: the middle of the quietest window in the last search_s, or the end when none is quieter."""
    n, hop = int(GAP_WIN_S * sample_rate), int(GAP_HOP_S * sample_rate)
    lo = max(0, len(audio) - int(search_s * sample_rate))
    region = audio[lo:]
    if search_s <= 0 or len(region) < n:
        return len(audio)
    energy = np.concatenate([[0.0], np.cumsum(np.square(region, dtype=np.float64))])
    starts = np.arange(0, len(region) - n + 1, hop)
    windows = energy[starts + n] - energy[starts]
    best = int(np.argmin(windows))
    # On flat audio no moment is better than the end, and cutting early would only shorten the chunk.
    if windows[best] >= windows[-1]:
        return len(audio)
    return lo + int(starts[best]) + n // 2


class Chunker:
    def __init__(
        self,
        min_s: float,
        max_s: float,
        silence_s: float,
        sample_rate: int = SAMPLE_RATE,
        is_silent: Callable[[np.ndarray], bool] = rms_silent,
        cut_search_s: float = 0.0,
        overlap_s: float = 0.0,
        holdback_s: float = 0.0,
    ) -> None:
        if holdback_s > overlap_s:
            raise ValueError("holdback_s must not exceed overlap_s: the next chunk must hear what this one holds back")
        self.min_s = min_s
        self.max_s = max_s
        self.silence_s = silence_s
        self.sample_rate = sample_rate
        self.is_silent = is_silent
        self.cut_search_s = cut_search_s
        self.overlap_s = overlap_s
        self.holdback_s = holdback_s
        self._buf = np.zeros(0, dtype=np.float32)
        self._t0: float | None = None
        # The last overlap_s of audio before the buffer, the next chunk's context.
        self._tail = np.zeros(0, dtype=np.float32)
        # Where the previous chunk stopped keeping words; the next chunk keeps from here.
        self._held_from: float | None = None
        self._last_t1: float | None = None

    @property
    def buffered_s(self) -> float:
        return len(self._buf) / self.sample_rate

    def push(self, frame: np.ndarray, t0: float) -> Chunk | None:
        if self._t0 is None:
            self._t0 = t0
        self._buf = np.concatenate([self._buf, frame.astype(np.float32, copy=False)])
        duration = self.buffered_s
        if duration >= self.max_s:
            return self._emit(quietest_cut(self._buf, self.cut_search_s, self.sample_rate), final=False)
        quiet = int(self.silence_s * self.sample_rate)
        if duration >= self.min_s and len(self._buf) >= quiet and self.is_silent(self._buf[-quiet:]):
            return self._emit(len(self._buf), final=False)
        return None

    def flush(self) -> Chunk | None:
        if len(self._buf) == 0:
            # Nothing new, but the last chunk held back its final words for a next chunk that will not come.
            if self._held_from is None or self._last_t1 is None:
                return None
            self._buf, self._t0 = self._buf[:0], self._last_t1
        return self._emit(len(self._buf), final=True)

    def _all_silent(self, audio: np.ndarray) -> bool:
        piece = max(1, int(self.silence_s * self.sample_rate))
        return all(self.is_silent(audio[i:i + piece]) for i in range(0, len(audio), piece))

    def _emit(self, cut: int, final: bool) -> Chunk | None:
        assert self._t0 is not None
        audio, rest = self._buf[:cut], self._buf[cut:]
        t0 = self._t0
        t1 = t0 + len(audio) / self.sample_rate
        keep_from = t0 if self._held_from is None else self._held_from
        keep_to = float("inf") if final else t1 - self.holdback_s
        context = self._tail
        held = context[max(0, len(context) - int(round((t0 - keep_from) * self.sample_rate))):]

        overlap = int(self.overlap_s * self.sample_rate)
        self._tail = np.concatenate([self._tail, audio])[-overlap:] if overlap > 0 else self._tail
        self._buf = rest
        self._t0 = t1 if len(rest) else None
        self._last_t1 = t1
        self._held_from = None if final else keep_to

        # Whisper given pure silence invents text; there is nothing here, held-back audio included, to transcribe.
        if self._all_silent(np.concatenate([held, audio])):
            return None
        return Chunk(audio=audio, t0=t0, t1=t1, context=context, keep_from=keep_from, keep_to=keep_to)
