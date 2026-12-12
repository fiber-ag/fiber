"""Every step, the last window of audio through the diarizer, and its local speakers through the registry."""

import time
from collections import deque
from typing import Callable

import numpy as np

from speech.clock import SAMPLE_RATE
from speech.diarizer import Diarizer, LocalSpeaker
from speech.events import DiarTurns, DiarWindow, Event, Match, SessionConfig, SpeakerMerged, SpeakerNew, SpeakerVoices, Turn, Voice
from speech.registry import Registry


def _usable(local: LocalSpeaker, min_speech_s: float) -> bool:
    e = local.embedding
    if local.speech_s < min_speech_s or e is None or not local.turns:
        return False
    return bool(np.all(np.isfinite(e))) and bool(np.any(e != 0))


def diarize_whole(
    config: SessionConfig, diarizer: Diarizer, audio: np.ndarray, registry: Registry, now: Callable[[], float] = time.time
) -> list[Event]:
    """
    A whole recording through the diarizer once. With all of the audio in front of it the diarizer's own clustering
    separates the speakers, so there are no windows to link and nothing to merge: each speaker it finds is one speaker,
    numbered in the order they are first heard. A voiceprint's n is how long the voice talked, in rolling-window steps,
    so the rules that ask how well a voice is known (n of 3, n of 5) mean the same for a recording as for a live stream.
    """
    before = now()
    locals_ = diarizer.diarize(audio)
    gpu_ms = round((now() - before) * 1000.0, 1)
    usable = sorted((s for s in locals_ if _usable(s, config.min_speech_s)), key=lambda s: s.turns[0][0])
    assignments = registry.match([(s.embedding, s.turns[0][0], s.turns[-1][1]) for s in usable])
    by_label = dict(zip((s.label for s in usable), assignments))
    talk = {a.speaker_id: s.speech_s for s, a in zip(usable, assignments)}

    events: list[Event] = [
        SpeakerNew(speaker_id=a.speaker_id, first_seen_t=round(s.turns[0][0], 3)) for s, a in zip(usable, assignments) if a.new
    ]
    matches: list[Match] = []
    turns: list[Turn] = []
    for local in locals_:
        a = by_label.get(local.label)
        if a is None:
            matches.append(Match(local=local.label, speech_s=round(local.speech_s, 1), speaker_id=None, scores={}))
            continue
        matches.append(Match(local=local.label, speech_s=round(local.speech_s, 1), speaker_id=a.speaker_id, scores=a.scores, new=a.new))
        turns += [Turn(t0=round(x, 3), t1=round(y, 3), speaker_id=a.speaker_id) for x, y in local.turns]
    turns.sort(key=lambda t: t.t0)
    window = DiarWindow(t0=0.0, t1=round(len(audio) / SAMPLE_RATE, 3))
    events.append(DiarTurns(window=window, turns=turns, matches=matches, gpu_ms=gpu_ms))
    voices = [
        Voice(speaker_id=sid, n=max(1, round(talk[sid] / config.diar_step_s)), embedding=emb)
        for sid, _, emb in registry.voices() if sid in talk
    ]
    if voices:
        events.append(SpeakerVoices(voices=voices))
    return events


class Diarization:
    def __init__(
        self,
        config: SessionConfig,
        diarizer: Diarizer,
        now: Callable[[], float] = time.time,
        start_t: float = 0.0,
        registry: Registry | None = None,
        persist: Callable[[dict], None] | None = None,
    ) -> None:
        self.config = config
        self.diarizer = diarizer
        self.now = now
        self.registry = registry if registry is not None else Registry(config.match_threshold, config.merge_threshold)
        self.persist = persist
        self.gpu_ms = 0.0
        self._ring: deque[np.ndarray] = deque()
        self._ring_samples = 0
        self._next_step = start_t + config.diar_step_s
        self._next_merge = start_t + config.merge_every_s
        self._last_t1 = start_t
        # How many windows each speaker's voiceprint averaged when it was last sent.
        self._sent: dict[str, int] = {}

    def push(self, frame: np.ndarray, t1: float) -> list[Event]:
        self._ring.append(frame)
        self._ring_samples += len(frame)
        limit = int(self.config.diar_window_s * SAMPLE_RATE)
        while self._ring_samples - len(self._ring[0]) >= limit:
            self._ring_samples -= len(self._ring.popleft())
        if t1 < self._next_step:
            return []
        while self._next_step <= t1:
            self._next_step += self.config.diar_step_s
        events = self._window(t1)
        if t1 >= self._next_merge:
            while self._next_merge <= t1:
                self._next_merge += self.config.merge_every_s
            events += self._merge()
        return events + self._voices()

    def finish(self, t1: float) -> list[Event]:
        """At source end the tail since the last step would otherwise stay unlabelled, and a late voice unmerged."""
        events = self._window(t1) if self._ring and t1 > self._last_t1 else []
        return events + self._merge() + self._voices()

    def _merge(self) -> list[SpeakerMerged]:
        merged = self.registry.merge()
        if merged:
            self._save()
        return [SpeakerMerged(speaker_id=gone, into=kept, score=score) for gone, kept, score in merged]

    def _voices(self) -> list[Event]:
        """The voiceprints that changed since they were last sent: a new voice is known by name within a window or two."""
        current = self.registry.voices()
        changed = [Voice(speaker_id=sid, n=n, embedding=emb) for sid, n, emb in current if self._sent.get(sid) != n]
        self._sent = {sid: n for sid, n, _ in current}
        return [SpeakerVoices(voices=changed)] if changed else []

    def _save(self) -> None:
        if self.persist is None:
            return
        try:
            self.persist(self.registry.snapshot())
        except OSError:
            pass  # a full disk must not stop transcription

    def _window(self, t1: float) -> list[Event]:
        self._last_t1 = t1
        audio = np.concatenate(list(self._ring))
        w0 = round(max(0.0, t1 - len(audio) / SAMPLE_RATE), 3)
        before = self.now()
        locals_ = self.diarizer.diarize(audio)
        self.gpu_ms = round((self.now() - before) * 1000.0, 1)

        usable = [s for s in locals_ if _usable(s, self.config.min_speech_s)]
        assignments = self.registry.match([(s.embedding, w0 + s.turns[0][0], w0 + s.turns[-1][1]) for s in usable])
        by_label = dict(zip((s.label for s in usable), assignments))
        self._save()

        events: list[Event] = []
        matches: list[Match] = []
        turns: list[Turn] = []
        for local in locals_:
            a = by_label.get(local.label)
            if a is None:
                matches.append(Match(local=local.label, speech_s=round(local.speech_s, 1), speaker_id=None, scores={}))
                continue
            if a.new:
                events.append(SpeakerNew(speaker_id=a.speaker_id, first_seen_t=round(w0 + local.turns[0][0], 3)))
            matches.append(Match(local=local.label, speech_s=round(local.speech_s, 1), speaker_id=a.speaker_id, scores=a.scores, new=a.new))
            turns += [Turn(t0=round(w0 + x, 3), t1=round(w0 + y, 3), speaker_id=a.speaker_id) for x, y in local.turns]
        turns.sort(key=lambda t: t.t0)
        events.append(DiarTurns(window=DiarWindow(t0=w0, t1=round(t1, 3)), turns=turns, matches=matches, gpu_ms=self.gpu_ms))
        return events
