"""Runs the real pipeline on recorded audio. Opt in: SPEECH_GPU_AUDIO=<path to a 16 kHz s16le audio.raw>."""

import os

import numpy as np
import pytest

from speech.diarization import Diarization
from speech.events import DiarTurns, SessionConfig

AUDIO = os.environ.get("SPEECH_GPU_AUDIO")

pytestmark = pytest.mark.skipif(not AUDIO, reason="set SPEECH_GPU_AUDIO to run on the GPU box")


def test_three_minutes_of_recorded_audio():
    from speech.diarizer import PyannoteDiarizer

    raw = np.fromfile(AUDIO, dtype=np.int16)[: 16000 * 180].astype(np.float32) / 32768.0
    d = Diarization(SessionConfig(), PyannoteDiarizer())
    events = []
    t = 0.0
    for i in range(0, len(raw), 8000):
        frame = raw[i : i + 8000]
        t = round(t + len(frame) / 16000, 3)
        events += d.push(frame, t)
    windows = [e for e in events if isinstance(e, DiarTurns)]
    assert len(windows) == 18
    assert all(w.window.t0 >= 0 and w.window.t1 > w.window.t0 for w in windows)
    assert all(b.window.t1 > a.window.t1 for a, b in zip(windows, windows[1:]))
    speakers = {t.speaker_id for w in windows for t in w.turns}
    assert 1 <= len(speakers) <= 6, speakers
    assert all(t.t0 >= w.window.t0 - 1e-6 and t.t1 <= w.window.t1 + 1e-6 for w in windows for t in w.turns)
