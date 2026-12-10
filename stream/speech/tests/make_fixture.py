"""Writes tests/fixtures/tone-3s.wav: a synthetic 3 s tone at 16 kHz mono. Not a recording of anyone."""

import wave
from pathlib import Path

import numpy as np

out = Path(__file__).parent / "fixtures" / "tone-3s.wav"
out.parent.mkdir(exist_ok=True)
t = np.arange(16000 * 3) / 16000
samples = (0.3 * np.sin(2 * np.pi * 440 * t) * 32767).astype(np.int16)
with wave.open(str(out), "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(16000)
    w.writeframes(samples.tobytes())
print(out)
