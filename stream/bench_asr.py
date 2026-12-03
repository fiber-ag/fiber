"""Time one ASR backend on a 16 kHz mono s16le file: uv run --group bench python bench_asr.py <pcm> <mlx|faster> <model>."""

import resource
import sys
import time

import numpy as np


def run_mlx(model: str, audio: np.ndarray) -> list[tuple[float, float, str]]:
    import mlx.core as mx
    import mlx_whisper

    out = mlx_whisper.transcribe(audio, path_or_hf_repo=model, language="en", condition_on_previous_text=False)
    print(f"  mlx peak {mx.get_peak_memory() / 2**20:.0f} MiB")
    return [(s["start"], s["end"], s["text"]) for s in out["segments"]]


def run_faster(model: str, audio: np.ndarray) -> list[tuple[float, float, str]]:
    from faster_whisper import WhisperModel

    m = run_faster.cache.setdefault(model, WhisperModel(model, device="cpu", compute_type="int8"))
    segs, _ = m.transcribe(audio, language="en", condition_on_previous_text=False, vad_filter=True)
    return [(s.start, s.end, s.text) for s in segs]


run_faster.cache = {}

if __name__ == "__main__":
    path, backend, model = sys.argv[1:4]
    audio = np.frombuffer(open(path, "rb").read(), dtype=np.int16).astype(np.float32) / 32768
    seconds = len(audio) / 16000
    fn = {"mlx": run_mlx, "faster": run_faster}[backend]
    for run in ("cold", "warm"):
        start = time.perf_counter()
        segs = fn(model, audio)
        took = time.perf_counter() - start
        print(f"{backend} {model} {run}: {took:.1f}s for {seconds:.0f}s audio, RTF {took / seconds:.3f}")
    print(f"  peak RSS {resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**20:.0f} MiB")
    for t0, t1, text in segs:
        print(f"  [{t0:5.1f}-{t1:5.1f}] {text.strip()}")
