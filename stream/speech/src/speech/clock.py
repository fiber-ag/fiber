"""The one clock. Stream seconds are decoded samples divided by the rate, nothing else."""

SAMPLE_RATE = 16000
FRAME_SAMPLES = 8000


class StreamClock:
    def __init__(self, sample_rate: int = SAMPLE_RATE, start_s: float = 0.0) -> None:
        self.sample_rate = sample_rate
        self.start_s = start_s
        self.samples = 0

    @property
    def t(self) -> float:
        return self.start_s + self.samples / self.sample_rate

    def advance(self, n_samples: int) -> tuple[float, float]:
        t0 = self.t
        self.samples += n_samples
        return t0, self.t
