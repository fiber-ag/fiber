"""Read the text in the caption region and pass a frame on only when that text changed."""

import base64
import io
import json
import logging
import re
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import numpy as np

from speech.events import CaptionFrame, CardFrame, Region

log = logging.getLogger(__name__)

MIN_SCORE = 0.6
_TOKEN = re.compile(r"[A-Z0-9]{2,}")


def tokens(text: str) -> frozenset[str]:
    return frozenset(_TOKEN.findall(text.upper()))


def changed(a: frozenset[str] | None, b: frozenset[str], threshold: float) -> bool:
    """True for the first frame, or when the token sets overlap (Jaccard) less than the threshold."""
    if a is None:
        return True
    union = a | b
    if not union:
        return False
    return len(a & b) / len(union) < threshold


class TextReader(Protocol):
    def read(self, rgb: np.ndarray) -> str: ...


class RapidReader:
    """
    RapidOCR; lines below MIN_SCORE are dropped and the rest joined by a space.

    On the GPU when onnxruntime-gpu and CUDA are there (about 0.13 s a crop on the box), else on the CPU (about 0.7 s).
    Captions are upright, so the angle classifier is skipped.
    """

    def __init__(self, gpu: bool = True) -> None:
        # The models load on the first read, on the reader's own thread: never on the server's event loop.
        self._gpu = gpu
        self._ocr = None
        self._lock = threading.Lock()

    def _load(self):
        import onnxruntime  # heavy; only loaded when captions run

        gpu = self._gpu

        cuda = gpu and "CUDAExecutionProvider" in onnxruntime.get_available_providers()
        if cuda:
            try:
                # onnxruntime-gpu finds cuDNN and cuBLAS in the nvidia wheels torch already brought.
                import torch  # noqa: F401

                onnxruntime.preload_dlls()
            except Exception as error:  # the CPU still reads, only slower
                log.warning("caption reader: no CUDA libraries, reading on the CPU: %s", error)
                cuda = False
        from rapidocr_onnxruntime import RapidOCR

        ocr = RapidOCR(det_use_cuda=cuda, cls_use_cuda=cuda, rec_use_cuda=cuda)
        log.info("caption reader on the %s", "GPU" if cuda else "CPU")
        return ocr

    def read(self, rgb: np.ndarray) -> str:
        with self._lock:
            if self._ocr is None:
                self._ocr = self._load()
        # RapidOCR follows OpenCV and expects BGR.
        result, _ = self._ocr(np.ascontiguousarray(rgb[..., ::-1]), use_cls=False)
        return " ".join(text for _, text, score in result or [] if float(score) >= MIN_SCORE)


def mask(rgb: np.ndarray, region: Region, masks: list[Region]) -> np.ndarray:
    """A copy of the region's crop with each mask, given in whole-frame fractions, filled black."""
    out = rgb.copy()
    h, w = out.shape[:2]
    rw, rh = region.x1 - region.x0, region.y1 - region.y0
    for m in masks:
        x0 = max(0, round((m.x0 - region.x0) / rw * w))
        x1 = min(w, round((m.x1 - region.x0) / rw * w))
        y0 = max(0, round((m.y0 - region.y0) / rh * h))
        y1 = min(h, round((m.y1 - region.y0) / rh * h))
        if x0 < x1 and y0 < y1:
            out[y0:y1, x0:x1] = 0
    return out


def cut(frame: np.ndarray, region: Region) -> np.ndarray:
    """The region of a whole frame, at the pixels VideoSpec.for_region gives the same region."""
    h, w = frame.shape[:2]
    even = lambda v: max(2, int(round(v / 2)) * 2)  # noqa: E731
    cw, ch = min(w, even(w * (region.x1 - region.x0))), min(h, even(h * (region.y1 - region.y0)))
    x, y = min(int(round(w * region.x0)), w - cw), min(int(round(h * region.y0)), h - ch)
    return frame[y : y + ch, x : x + cw]


# The whole frame is kept as proof of who a caption named, not read by anything: smaller is fine.
WHOLE_QUALITY = 70


def encode_jpeg(rgb: np.ndarray, quality: int = 80) -> bytes:
    # Imported here: the server imports this module, and an env without Pillow must still start (captions off).
    from PIL import Image

    buf = io.BytesIO()
    Image.fromarray(rgb).save(buf, format="JPEG", quality=quality)
    return buf.getvalue()


class CaptionGate:
    """
    Remembers the tokens it last sent and lets a frame through only when they changed.

    It reads and encodes the crop it is given as is: masking is the caller's job (LiveCaptionFeed does it).
    """

    def __init__(self, reader: TextReader, change: float) -> None:
        self.reader = reader
        self.change = change
        self._last: frozenset[str] | None = None

    def offer(self, t: float, rgb: np.ndarray) -> tuple[float, str, bytes] | None:
        text = self.reader.read(rgb)
        toks = tokens(text)
        if not changed(self._last, toks, self.change):
            return None
        self._last = toks
        return t, text, encode_jpeg(rgb)


class CaptionFeed(Protocol):
    def take(self, upto_t: float) -> list[CaptionFrame | CardFrame]: ...

    def finish(self, timeout: float | None = None) -> bool:
        """The source has ended: hand on what is still being read before the session ends. False when it timed out."""
        ...


def _frame(t: float, text: str, jpeg: bytes, whole: bytes | None = None) -> CaptionFrame:
    b64 = lambda data: base64.b64encode(data).decode("ascii")  # noqa: E731
    return CaptionFrame(t=t, ocr_text=text, jpeg_b64=b64(jpeg), frame_b64=None if whole is None else b64(whole))


@dataclass
class CardReading:
    """
    How a feed of whole pictures reads them for printed cards: every picture up to lead_s, then one every every_s.

    The gate is its own, apart from the caption band's: the whole picture's text changes on its own clock.
    """

    gate: CaptionGate
    lead_s: float
    every_s: float


# Crops in a row that fail to read before the feed gives up.
MAX_FAILURES = 3

# Below this mean difference (0..1, on a small grey copy) a crop is the one already read, so its text is too.
SAME_PIXELS = 0.008


def _thumb(rgb: np.ndarray) -> np.ndarray:
    return rgb[::4, ::4].mean(axis=2, dtype=np.float32)


class LiveCaptionFeed:
    """
    Crops in from the video thread, sent frames out to the session loop.

    Every crop is read, in order: a caption shows for a few seconds, so dropping crops while catching up would drop
    captions. When reading falls behind, push() blocks, which slows the video download, never the audio. A crop that
    looks the same as the last one read is not read again. The loop takes a frame once the audio clock has reached it.

    With `whole`, what comes in is the whole picture: the region is cut from it here, and a frame that is sent carries
    the whole picture too.
    """

    def __init__(
        self, gate: CaptionGate, region: Region, masks: list[Region], backlog: int = 64, whole: bool = False, cards: CardReading | None = None
    ) -> None:
        self._gate = gate
        # Cards are read off the whole picture, so only a feed given whole pictures can read them.
        self._cards = cards if whole else None
        self._last_card_t: float | None = None
        self._last_card_thumb: np.ndarray | None = None
        self._region = region
        self._masks = masks
        self._whole = whole
        self._backlog = backlog
        self._lock = threading.Condition()
        self._queue: list[tuple[float, np.ndarray]] = []
        self._ready: list[CaptionFrame | CardFrame] = []
        self._busy = False
        self._closed = False
        self._last_thumb: np.ndarray | None = None
        self._failures = 0
        self._worker = threading.Thread(target=self._run, daemon=True, name="caption-reader")
        self._worker.start()

    def push(self, t: float, rgb: np.ndarray) -> None:
        with self._lock:
            while len(self._queue) >= self._backlog and not self._closed:
                self._lock.wait()
            if self._closed:
                return
            self._queue.append((t, rgb))
            self._lock.notify_all()

    def take(self, upto_t: float) -> list[CaptionFrame | CardFrame]:
        with self._lock:
            out = [f for f in self._ready if f.t <= upto_t]
            self._ready = [f for f in self._ready if f.t > upto_t]
        return out

    def finish(self, timeout: float | None = None) -> bool:
        """Waits until every crop pushed so far is read; False when the timeout ran out first."""
        with self._lock:
            return self._lock.wait_for(lambda: (not self._queue and not self._busy) or self._closed, timeout=timeout)

    def close(self) -> None:
        with self._lock:
            self._closed = True
            self._lock.notify_all()

    def _read(self, t: float, rgb: np.ndarray) -> None:
        picture = rgb if self._whole else None
        if picture is not None:
            rgb = cut(picture, self._region)
        self._read_crop(t, rgb, picture)
        if picture is not None and self._cards is not None:
            self._read_card(t, picture)

    def _read_crop(self, t: float, rgb: np.ndarray, picture: np.ndarray | None) -> None:
        crop = mask(rgb, self._region, self._masks) if self._masks else rgb
        thumb = _thumb(crop)
        if self._last_thumb is not None and float(np.abs(thumb - self._last_thumb).mean()) / 255 < SAME_PIXELS:
            return
        self._last_thumb = thumb
        sent = self._gate.offer(t, crop)
        if sent is not None:
            with self._lock:
                self._ready.append(_frame(*sent, whole=None if picture is None else encode_jpeg(picture, WHOLE_QUALITY)))

    def _read_card(self, t: float, picture: np.ndarray) -> None:
        """The whole picture, read when it is due and looks new; sent when its words changed."""
        cards = self._cards
        assert cards is not None
        if t > cards.lead_s and self._last_card_t is not None and t - self._last_card_t < cards.every_s:
            return
        self._last_card_t = t
        thumb = _thumb(picture)
        if self._last_card_thumb is not None and float(np.abs(thumb - self._last_card_thumb).mean()) / 255 < SAME_PIXELS:
            return
        self._last_card_thumb = thumb
        sent = cards.gate.offer(t, picture)
        if sent is not None:
            at, text, jpeg = sent
            with self._lock:
                self._ready.append(CardFrame(t=at, ocr_text=text, frame_b64=base64.b64encode(jpeg).decode("ascii")))

    def _run(self) -> None:
        while True:
            with self._lock:
                self._lock.wait_for(lambda: self._queue or self._closed)
                if self._closed:
                    return
                t, rgb = self._queue.pop(0)
                self._busy = True
                self._lock.notify_all()
            try:
                self._read(t, rgb)
                self._failures = 0
            except Exception as error:  # one unreadable crop must not end captions for the session
                self._failures += 1
                log.warning("caption crop at %.1f s not read: %s", t, error)
                if self._failures >= MAX_FAILURES:
                    # A reader that cannot load or keeps failing: the session goes on without captions.
                    log.warning("caption reader failed %d times in a row; captions off for this session", self._failures)
                    self.close()
            finally:
                with self._lock:
                    self._busy = False
                    self._lock.notify_all()


class ReplayCaptionFeed:
    """The crops a session kept, handed out again as the replay's audio clock passes their time."""

    def __init__(self, directory: Path, start_s: float = 0.0) -> None:
        self._directory = directory
        self._rows = []
        for line in (directory / "frames.jsonl").read_text(encoding="utf-8").splitlines():
            try:
                self._rows.append(json.loads(line))
            except json.JSONDecodeError:  # a line cut short when the original session was killed
                continue
        # A replay that starts later in the stream (a resume) skips the crops before its start.
        self._rows = sorted((r for r in self._rows if r["t"] >= start_s), key=lambda r: r["t"])

    def finish(self, timeout: float | None = None) -> bool:
        return True

    def take(self, upto_t: float) -> list[CaptionFrame | CardFrame]:
        out: list[CaptionFrame | CardFrame] = []
        while self._rows and self._rows[0]["t"] <= upto_t:
            row = self._rows.pop(0)
            path = self._directory / "frames" / row["file"]
            if path.is_file():
                out.append(_frame(row["t"], row["ocr_text"], path.read_bytes()))
        return out
