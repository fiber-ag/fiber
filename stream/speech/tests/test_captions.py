import numpy as np
import pytest
from pydantic import ValidationError

from speech.captions import CaptionGate, changed, mask, tokens
from speech.events import Region


def test_tokens_keeps_upper_case_runs_of_two_or_more():
    assert tokens("Arif Husain T.ROWE a") == {"ARIF", "HUSAIN", "ROWE"}


def test_changed():
    assert changed(None, frozenset(), 0.5) is True
    assert changed(frozenset(), frozenset(), 0.5) is False
    assert changed(frozenset({"A1", "B2"}), frozenset(), 0.5) is True
    assert changed(frozenset({"AB", "CD", "EF"}), frozenset({"AB", "CD", "EF", "GH"}), 0.5) is False


class FakeReader:
    def __init__(self, texts: list[str]) -> None:
        self.texts = iter(texts)

    def read(self, rgb: np.ndarray) -> str:
        return next(self.texts)


def test_gate_sends_only_when_the_text_changes():
    texts = ["", "", "TYLER KENDALL", "TYLER KENDALL", "TYLER KENDALL BREAKING", ""]
    gate = CaptionGate(FakeReader(texts), 0.5)
    rgb = np.zeros((8, 8, 3), dtype=np.uint8)
    sent = [i for i in range(len(texts)) if gate.offer(float(i), rgb) is not None]
    assert sent == [0, 2, 5]


def test_mask_blacks_the_masked_part_of_the_crop():
    region = Region()
    crop = np.full((10, 20, 3), 255, dtype=np.uint8)
    out = mask(crop, region, [Region(x0=0.5, y0=region.y0, x1=1.0, y1=region.y1)])
    assert (out[:, :10] == 255).all()
    assert (out[:, 10:] == 0).all()
    assert (crop == 255).all()  # a copy


def test_region_must_be_ordered():
    with pytest.raises(ValidationError):
        Region(x0=0.5, x1=0.4)


def test_the_live_feed_reads_every_crop_in_order_and_skips_one_it_already_read():
    import numpy as np

    from speech.captions import CaptionGate, LiveCaptionFeed
    from speech.events import Region

    texts = iter(["TYLER KENDALL", "", "GUY JOHNSON"])
    read: list[float] = []

    class Reader:
        def read(self, rgb):
            read.append(0)
            return next(texts)

    feed = LiveCaptionFeed(CaptionGate(Reader(), 0.5), Region(), [], backlog=2)
    a, b, c = (np.full((8, 8, 3), v, dtype=np.uint8) for v in (0, 200, 90))
    for t, crop in [(0.0, a), (1.0, a), (2.0, b), (3.0, c)]:
        feed.push(t, crop)  # backlog 2: the third push waits for the reader instead of dropping a crop
    feed.finish(timeout=5)
    feed.close()
    # t=1 looks like t=0 and is not read again; every other crop is read and, its text having changed, sent.
    assert len(read) == 3
    assert [(f.t, f.ocr_text) for f in feed.take(1e9)] == [(0.0, "TYLER KENDALL"), (2.0, ""), (3.0, "GUY JOHNSON")]


def test_a_replay_from_a_later_start_skips_the_crops_before_it(tmp_path):
    import json

    from speech.captions import ReplayCaptionFeed

    (tmp_path / "frames").mkdir()
    for t in (1.0, 5.0):
        (tmp_path / "frames" / f"{t:.3f}.jpg").write_bytes(b"jpeg")
    (tmp_path / "frames.jsonl").write_text("".join(json.dumps({"t": t, "file": f"{t:.3f}.jpg", "ocr_text": "X"}) + "\n" for t in (1.0, 5.0)))
    assert [f.t for f in ReplayCaptionFeed(tmp_path, start_s=3.0).take(1e9)] == [5.0]

def test_a_feed_given_whole_pictures_reads_the_region_and_sends_the_whole_picture_too():
    import base64

    from speech.captions import LiveCaptionFeed, cut
    from speech.source import VideoSpec

    seen: list[tuple[int, int]] = []

    class Reader:
        def read(self, rgb):
            seen.append(rgb.shape[:2])
            return "BROOKE ROACH"

    region = Region()
    spec = VideoSpec.for_region(1.0, region)
    picture = np.zeros((720, 1280, 3), dtype=np.uint8)
    picture[396:630] = 200  # the default caption band
    assert cut(picture, region).shape[:2] == (spec.height, spec.width) and int(cut(picture, region).min()) == 200
    feed = LiveCaptionFeed(CaptionGate(Reader(), 0.5), region, [], whole=True)
    feed.push(0.0, picture)
    feed.finish(timeout=5)
    feed.close()
    [frame] = feed.take(1e9)
    assert seen == [(spec.height, spec.width)]
    from PIL import Image
    import io

    assert Image.open(io.BytesIO(base64.b64decode(frame.jpeg_b64))).size == (spec.width, spec.height)
    assert Image.open(io.BytesIO(base64.b64decode(frame.frame_b64))).size == (1280, 720)


def test_a_feed_reading_cards_sends_a_whole_picture_whose_words_changed_early_on_then_one_now_and_then():
    from speech.captions import CardReading, LiveCaptionFeed
    from speech.events import CardFrame

    whole_reads: list[float] = []
    card_texts = iter(["The Changing World Order Ray Dalio Founder & Mentor", "GLOBAL MARKETS SUMMIT", "GLOBAL MARKETS SUMMIT", "Panel Ann Host Bob Guest"])

    class CropReader:
        def read(self, rgb):
            return ""

    class CardReader:
        def read(self, rgb):
            whole_reads.append(rgb.shape[0])
            return next(card_texts)

    cards = CardReading(CaptionGate(CardReader(), 0.5), lead_s=10.0, every_s=30.0)
    feed = LiveCaptionFeed(CaptionGate(CropReader(), 0.5), Region(), [], whole=True, cards=cards)
    card, stage, slide = (np.full((72, 128, 3), v, dtype=np.uint8) for v in (40, 160, 90))
    # 0 s: the card; 1 s: the same picture (not read again); 5 s: the stage; 20 s and 25 s: not due after the lead;
    # 40 s: due, the stage again (read, same words, not sent); 80 s: a new slide.
    for t, picture in [(0.0, card), (1.0, card), (5.0, stage), (20.0, card), (25.0, slide), (40.0, slide), (80.0, card)]:
        feed.push(t, picture)
    feed.finish(timeout=5)
    feed.close()
    sent = [f for f in feed.take(1e9) if isinstance(f, CardFrame)]
    assert [(f.t, f.ocr_text) for f in sent] == [(0.0, "The Changing World Order Ray Dalio Founder & Mentor"), (5.0, "GLOBAL MARKETS SUMMIT"), (80.0, "Panel Ann Host Bob Guest")]
    assert whole_reads == [72, 72, 72, 72]
    import base64
    import io

    from PIL import Image

    assert Image.open(io.BytesIO(base64.b64decode(sent[0].frame_b64))).size == (128, 72)


def test_a_feed_without_cards_or_without_whole_pictures_reads_no_cards():
    from speech.captions import CardReading, LiveCaptionFeed
    from speech.events import CardFrame

    class Reader:
        def read(self, rgb):
            return "RAY DALIO"

    cards = CardReading(CaptionGate(Reader(), 0.5), lead_s=10.0, every_s=30.0)
    for feed in (LiveCaptionFeed(CaptionGate(Reader(), 0.5), Region(), [], whole=True), LiveCaptionFeed(CaptionGate(Reader(), 0.5), Region(), [], cards=cards)):
        feed.push(0.0, np.zeros((72, 128, 3), dtype=np.uint8))
        feed.finish(timeout=5)
        feed.close()
        assert not [f for f in feed.take(1e9) if isinstance(f, CardFrame)]
