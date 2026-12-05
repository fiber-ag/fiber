from collections import Counter
from typing import NamedTuple

import numpy as np

from .asr import Word, segment
from .store import Segment


class Turn(NamedTuple):
    t0: float
    t1: float
    speaker: str


def word_speakers(words: list[Word], turns: list[Turn]) -> list[str | None]:
    """Each word takes the speaker whose turn overlaps it most; a word no turn covers takes its neighbour's."""
    speakers: list[str | None] = []
    for w in words:
        overlap, best = max(((min(w.t1, t.t1) - max(w.t0, t.t0), t.speaker) for t in turns), default=(0.0, None))
        speakers.append(best if overlap > 0 else None)
    for i in range(1, len(speakers)):
        speakers[i] = speakers[i] or speakers[i - 1]
    first = next((s for s in speakers if s), None)
    return [s or first for s in speakers]


def split_by_speaker(words: list[Word], speakers: list[str | None], min_words: int = 2) -> list[Segment]:
    """Cuts a whisper segment where the speaker changes. A run shorter than min_words is diarization jitter and
    joins its neighbour; each part's speaker is the majority of its words."""
    runs: list[list[int]] = []
    for i, s in enumerate(speakers):
        if runs and speakers[runs[-1][0]] == s:
            runs[-1].append(i)
        else:
            runs.append([i])
    majority = lambda run: Counter(speakers[i] for i in run).most_common(1)[0][0]
    parts: list[list[int]] = []
    for run in runs:
        if parts and (len(run) < min_words or majority(parts[-1]) == speakers[run[0]]):
            parts[-1] += run
        else:
            parts.append(run)
    if len(parts) > 1 and len(parts[0]) < min_words:
        first = parts.pop(0)
        parts[0] = first + parts[0]
    return [segment([words[i] for i in p], majority(p)) for p in parts]


class Registry:
    """Session-wide speaker ids. Each diarization window labels its speakers locally; a local speaker whose
    embedding is within `threshold` cosine similarity of a known centroid keeps that id, otherwise it gets the
    next S<n>. Matching is one-to-one, best pair first, so two voices in one window never share an id. A snapshot
    restored after a restart keeps the ids, so S3 is still the same voice."""

    def __init__(self, threshold: float = 0.7):
        self.threshold = threshold
        self.centroids: list[np.ndarray] = []
        self.counts: list[int] = []
        self.labels: list[str] = []

    def snapshot(self) -> dict[str, tuple[np.ndarray, int]]:
        return {label: (c.copy(), n) for label, c, n in zip(self.labels, self.centroids, self.counts)}

    def restore(self, voices: dict[str, tuple[np.ndarray, int]]) -> None:
        for label, (c, n) in voices.items():
            self.labels.append(label)
            self.centroids.append(np.asarray(c, dtype=np.float64))
            self.counts.append(n)

    def assign(self, embeddings: dict[str, np.ndarray]) -> dict[str, str]:
        unit = {}
        for label, e in embeddings.items():
            norm = np.linalg.norm(e)
            if np.isfinite(norm) and norm > 0:
                unit[label] = np.asarray(e, dtype=np.float64) / norm
        pairs = sorted(
            ((float(e @ c / np.linalg.norm(c)), label, k) for label, e in unit.items() for k, c in enumerate(self.centroids)),
            reverse=True,
        )
        match: dict[str, int] = {}
        for sim, label, k in pairs:
            if sim >= self.threshold and label not in match and k not in match.values():
                match[label] = k
        for label in unit:
            if label not in match:
                self.centroids.append(np.zeros_like(unit[label]))
                self.counts.append(0)
                self.labels.append(f"S{max((int(l[1:]) for l in self.labels), default=0) + 1}")
                match[label] = len(self.centroids) - 1
        for label, k in match.items():
            self.centroids[k] = (self.centroids[k] * self.counts[k] + unit[label]) / (self.counts[k] + 1)
            self.counts[k] += 1
        return {label: self.labels[k] for label, k in match.items()}
