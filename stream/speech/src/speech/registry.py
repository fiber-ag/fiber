"""The session's speakers across windows. Pure numpy: the audit trail of every label starts here."""

from dataclasses import dataclass

import numpy as np


@dataclass
class Assignment:
    speaker_id: str
    scores: dict[str, float]
    new: bool


@dataclass
class _Entry:
    speaker_id: str
    centroid: np.ndarray
    n: int
    first_seen_t: float
    last_seen_t: float


def _unit(v: np.ndarray) -> np.ndarray:
    norm = float(np.linalg.norm(v))
    return v / norm if norm > 0 else v


def _cos(a: np.ndarray, b: np.ndarray) -> float:
    na, nb = float(np.linalg.norm(a)), float(np.linalg.norm(b))
    if na == 0 or nb == 0:
        return 0.0
    return float(np.dot(a, b) / (na * nb))


def _number(speaker_id: str) -> int:
    return int(speaker_id[1:])


class Registry:
    def __init__(self, match_threshold: float, merge_threshold: float, floor: int = 0) -> None:
        self.match_threshold = match_threshold
        self.merge_threshold = merge_threshold
        self._entries: dict[str, _Entry] = {}
        self._created = floor

    def snapshot(self) -> dict:
        return {
            "created": self._created,
            "entries": [
                {
                    "speaker_id": e.speaker_id,
                    "centroid": [float(x) for x in e.centroid],
                    "n": e.n,
                    "first_seen_t": e.first_seen_t,
                    "last_seen_t": e.last_seen_t,
                }
                for e in self._entries.values()
            ],
        }

    @classmethod
    def restore(cls, data: dict, match_threshold: float, merge_threshold: float, floor: int = 0) -> "Registry":
        r = cls(match_threshold, merge_threshold)
        for e in data["entries"]:
            r._entries[e["speaker_id"]] = _Entry(
                e["speaker_id"], np.array(e["centroid"], dtype=np.float64), int(e["n"]), float(e["first_seen_t"]), float(e["last_seen_t"])
            )
        r._created = max(int(data["created"]), floor)
        return r

    def ids(self) -> list[str]:
        return list(self._entries)

    def voices(self) -> list[tuple[str, int, list[float]]]:
        """Each speaker's id, how many windows its voiceprint averages, and the voiceprint itself."""
        return [(e.speaker_id, e.n, [round(float(x), 5) for x in e.centroid]) for e in self._entries.values()]

    def match(self, locals_: list[tuple[np.ndarray, float, float]]) -> list[Assignment]:
        existing = list(self._entries.values())
        scores = [{e.speaker_id: round(_cos(emb, e.centroid), 3) for e in existing} for emb, _, _ in locals_]
        pairs = sorted(
            ((s, i, sid) for i, row in enumerate(scores) for sid, s in row.items() if s >= self.match_threshold),
            key=lambda p: -p[0],
        )
        chosen: dict[int, str] = {}
        taken: set[str] = set()
        for _, i, sid in pairs:
            if i in chosen or sid in taken:
                continue
            chosen[i] = sid
            taken.add(sid)
        out: list[Assignment] = []
        for i, (emb, first_t, last_t) in enumerate(locals_):
            if i in chosen:
                entry = self._entries[chosen[i]]
                entry.centroid = (entry.centroid * entry.n + _unit(emb)) / (entry.n + 1)
                entry.n += 1
                entry.last_seen_t = max(entry.last_seen_t, last_t)
                out.append(Assignment(entry.speaker_id, scores[i], False))
            else:
                self._created += 1
                sid = f"S{self._created}"
                self._entries[sid] = _Entry(sid, _unit(emb).astype(np.float64), 1, first_t, last_t)
                out.append(Assignment(sid, scores[i], True))
        return out

    def merge(self) -> list[tuple[str, str, float]]:
        merges: list[tuple[str, str, float]] = []
        while True:
            entries = list(self._entries.values())
            best: tuple[float, _Entry, _Entry] | None = None
            for i, a in enumerate(entries):
                for b in entries[i + 1 :]:
                    s = _cos(a.centroid, b.centroid)
                    if s >= self.merge_threshold and (best is None or s > best[0]):
                        best = (s, a, b)
            if best is None:
                return merges
            score, a, b = best
            keep, gone = sorted((a, b), key=lambda e: (e.first_seen_t, _number(e.speaker_id)))
            keep.centroid = (keep.centroid * keep.n + gone.centroid * gone.n) / (keep.n + gone.n)
            keep.n += gone.n
            keep.first_seen_t = min(keep.first_seen_t, gone.first_seen_t)
            keep.last_seen_t = max(keep.last_seen_t, gone.last_seen_t)
            del self._entries[gone.speaker_id]
            merges.append((gone.speaker_id, keep.speaker_id, round(score, 3)))
