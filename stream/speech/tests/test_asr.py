import numpy as np

from speech.asr import FakeTranscriber, to_segment
from speech.events import Word


def test_to_segment_shifts_times_by_offset_and_joins_text():
    words = [Word(w="the", t0=0.1, t1=0.3, p=0.9), Word(w="fed", t0=0.4, t1=0.8, p=0.7)]
    segment = to_segment(words, offset=100.0)
    assert segment is not None
    assert (segment.t0, segment.t1) == (100.1, 100.8)
    assert segment.text == "the fed"
    assert [w.t0 for w in segment.words] == [100.1, 100.4]


def test_to_segment_returns_none_for_no_words():
    assert to_segment([], offset=5.0) is None


def test_fake_transcriber_plays_its_script_then_silence():
    fake = FakeTranscriber([[Word(w="a", t0=0.0, t1=0.5, p=1.0)]])
    audio = np.zeros(16000, dtype=np.float32)
    assert [w.w for w in fake.transcribe(audio)] == ["a"]
    assert fake.transcribe(audio) == []
    assert fake.name == "fake"


def test_to_segment_keeps_only_the_chunks_own_words():
    from speech.asr import to_segment
    from speech.events import Word

    words = [Word(w="held", t0=0.2, t1=0.6, p=1.0), Word(w="mine", t0=1.6, t1=2.0, p=1.0), Word(w="next", t0=6.2, t1=6.8, p=1.0)]
    segment = to_segment(words, 10.0, keep=(11.0, 16.0))
    assert segment is not None and segment.text == "mine" and segment.t0 == 11.6


def test_a_chunk_whisper_stopped_early_on_is_read_again_without_its_context():
    import numpy as np

    from speech.asr import FakeTranscriber, read_chunk
    from speech.chunker import Chunk
    from speech.events import Word

    loud = np.full(16000 * 10, 0.3, dtype=np.float32)
    chunk = Chunk(audio=loud, t0=20.0, t1=30.0, context=loud[: 16000 * 2], keep_from=19.0, keep_to=29.0)
    transcriber = FakeTranscriber([
        # Heard from 18 s: the held-back word, then one repeated word, then nothing for 9 s of speech.
        [Word(w="held", t0=1.2, t1=1.6, p=1.0), Word(w="again", t0=2.2, t1=2.6, p=1.0)],
        # Read again from 20 s without the context.
        [Word(w="one", t0=1.0, t1=1.4, p=1.0), Word(w="two", t0=5.0, t1=5.4, p=1.0), Word(w="three", t0=8.0, t1=8.4, p=1.0)],
    ])
    segment = read_chunk(transcriber, chunk)
    assert segment is not None and segment.text == "held one two three"


def test_a_chunk_whisper_read_to_the_end_is_not_read_again():
    import numpy as np

    from speech.asr import FakeTranscriber, read_chunk
    from speech.chunker import Chunk
    from speech.events import Word

    loud = np.full(16000 * 10, 0.3, dtype=np.float32)
    chunk = Chunk(audio=loud, t0=20.0, t1=30.0, context=loud[: 16000 * 2], keep_from=19.0, keep_to=29.0)
    transcriber = FakeTranscriber([[Word(w="all", t0=3.0, t1=3.4, p=1.0), Word(w="through", t0=10.0, t1=10.4, p=1.0)], [Word(w="never", t0=0.0, t1=0.4, p=1.0)]])
    segment = read_chunk(transcriber, chunk)
    assert segment is not None and segment.text == "all through"


def test_a_word_heard_either_side_of_the_join_is_sent_once():
    from speech.asr import drop_repeat
    from speech.events import AsrSegment, Word

    previous = [Word(w="like", t0=9.0, t1=9.3, p=1.0), Word(w="a", t0=9.3, t1=9.5, p=1.0)]
    words = [Word(w="a", t0=9.4, t1=9.6, p=1.0), Word(w="little", t0=9.6, t1=9.9, p=1.0)]
    segment = drop_repeat(AsrSegment(t0=9.4, t1=9.9, text="a little", words=words), previous)
    assert segment is not None and segment.text == "little"


def test_a_word_said_again_later_is_kept():
    from speech.asr import drop_repeat
    from speech.events import AsrSegment, Word

    previous = [Word(w="no", t0=9.0, t1=9.3, p=1.0)]
    words = [Word(w="no", t0=11.0, t1=11.3, p=1.0)]
    assert drop_repeat(AsrSegment(t0=11.0, t1=11.3, text="no", words=words), previous).text == "no"


def test_pieces_that_continue_a_word_are_joined_to_it():
    from speech.asr import join_pieces

    pieces = [(" the", 0.0, 0.2, 0.9), (" U", 0.2, 0.4, 0.9), (".S.", 0.4, 0.6, 0.8), (" yield", 0.6, 0.9, 0.9),
              (" 4", 1.0, 1.1, 0.9), (".93%.", 1.1, 1.5, 0.7), (" build", 2.0, 2.3, 0.9), ("-out", 2.3, 2.6, 0.9),
              (" S", 3.0, 3.1, 0.9), ("&P", 3.1, 3.3, 0.9), (" you", 4.0, 4.1, 0.9), ("'ve", 4.1, 4.3, 0.9)]
    words = join_pieces(pieces)
    assert [w.w for w in words] == ["the", "U.S.", "yield", "4.93%.", "build-out", "S&P", "you've"]
    assert (words[1].t0, words[1].t1, words[1].p) == (0.2, 0.6, 0.8)


def test_a_piece_with_its_own_space_or_a_letter_is_a_word():
    from speech.asr import join_pieces

    # A dash said on its own keeps its space; a first word without one is still a word, never glued to nothing.
    words = join_pieces([("Rates", 0.0, 0.3, 0.9), (" -", 0.3, 0.4, 0.9), (" fell", 0.4, 0.7, 0.9), ("again", 0.7, 0.9, 0.9)])
    assert [w.w for w in words] == ["Rates", "-", "fell", "again"]


def _loud_chunk():
    import numpy as np

    from speech.chunker import Chunk

    loud = np.full(16000 * 10, 0.3, dtype=np.float32)
    return Chunk(audio=loud, t0=20.0, t1=30.0, context=loud[: 16000 * 2], keep_from=19.0, keep_to=29.0)


def test_speech_skipped_mid_chunk_is_read_again_without_vad_when_asked():
    from speech.asr import FakeTranscriber, ReadOptions, read_chunk
    from speech.events import Word

    # Words at 20-21 s and 27-28 s of a chunk that is loud throughout: 6 s in the middle went unread.
    first = [Word(w="start", t0=2.0, t1=2.5, p=1.0), Word(w="end", t0=9.0, t1=9.5, p=1.0)]
    again = [Word(w="start", t0=0.0, t1=0.5, p=1.0), Word(w="the", t0=2.0, t1=2.3, p=1.0),
             Word(w="middle", t0=4.0, t1=4.5, p=1.0), Word(w="end", t0=7.0, t1=7.5, p=1.0)]
    transcriber = FakeTranscriber([first, again])
    segment = read_chunk(transcriber, _loud_chunk(), ReadOptions(prompt="Hello, and welcome.", gap_s=1.5))
    assert segment is not None and segment.text == "start the middle end"
    assert transcriber.calls == [{"prompt": "Hello, and welcome.", "vad": True}, {"prompt": "Hello, and welcome.", "vad": False}]


def test_a_mid_chunk_gap_is_left_alone_by_default():
    from speech.asr import FakeTranscriber, read_chunk
    from speech.events import Word

    first = [Word(w="start", t0=2.0, t1=2.5, p=1.0), Word(w="end", t0=10.5, t1=11.0, p=1.0)]
    transcriber = FakeTranscriber([first, [Word(w="never", t0=0.0, t1=0.4, p=1.0)]])
    segment = read_chunk(transcriber, _loud_chunk())
    assert segment is not None and segment.text == "start end"
    assert len(transcriber.calls) == 1


def test_a_quiet_gap_is_not_read_again():
    import numpy as np

    from speech.asr import FakeTranscriber, ReadOptions, read_chunk
    from speech.chunker import Chunk
    from speech.events import Word

    audio = np.full(16000 * 10, 0.3, dtype=np.float32)
    audio[16000 * 2:16000 * 7] = 0.0  # a pause of 5 s
    chunk = Chunk(audio=audio, t0=20.0, t1=30.0, context=audio[: 16000 * 2], keep_from=19.0, keep_to=29.0)
    first = [Word(w="before", t0=2.5, t1=3.5, p=1.0), Word(w="after", t0=9.0, t1=9.5, p=1.0), Word(w="on", t0=10.0, t1=10.6, p=1.0),
             Word(w="and", t0=10.6, t1=11.2, p=1.0)]
    transcriber = FakeTranscriber([first, [Word(w="never", t0=0.0, t1=0.4, p=1.0)]])
    segment = read_chunk(transcriber, chunk, ReadOptions(gap_s=1.5))
    assert segment is not None and segment.text == "before after on and"
    assert len(transcriber.calls) == 1


def test_a_word_stretched_over_a_skipped_passage_does_not_hide_it():
    from speech.asr import FakeTranscriber, ReadOptions, read_chunk
    from speech.events import Word

    # Whisper gives the word before a skip the whole skipped time: 20.5 s to 27 s.
    first = [Word(w="so", t0=2.0, t1=2.5, p=1.0), Word(w="stretched", t0=2.5, t1=9.0, p=0.4), Word(w="end", t0=9.0, t1=9.5, p=1.0)]
    again = [Word(w="so", t0=0.0, t1=0.5, p=1.0), Word(w="much", t0=1.0, t1=1.4, p=1.0), Word(w="more", t0=3.0, t1=3.4, p=1.0),
             Word(w="end", t0=7.0, t1=7.5, p=1.0)]
    segment = read_chunk(FakeTranscriber([first, again]), _loud_chunk(), ReadOptions(gap_s=1.5))
    assert segment is not None and segment.text == "so much more end"
