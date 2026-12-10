import argparse
import os
import signal
import sys
import threading

from .push import Pusher, poster
from .sessions import Manager
from .store import Store


# Settings per hardware class; any flag given alongside --profile overrides that one setting.
PROFILES = {
    "max": {"device": "cuda", "asr_model": "large-v3", "compute_type": "float16", "diarize": True, "diarize_window_s": 60.0},
    "balanced": {"device": "cuda", "asr_model": "large-v3-turbo", "compute_type": "int8_float16", "diarize": True, "diarize_window_s": 60.0},
    "light": {"device": "cuda", "asr_model": "large-v3-turbo", "compute_type": "int8_float16", "diarize": True, "diarize_window_s": 30.0},
    "cpu": {"device": "cpu", "asr_model": "small", "compute_type": "int8", "diarize": False, "diarize_window_s": 60.0},
}


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(prog="fiber-speech", description="Transcribe live YouTube streams and uploads with speaker labels and push them to Fiber.")
    ap.add_argument("--profile", choices=PROFILES, default="max",
                    help="max: 24 GB+ GPU; balanced: 8-12 GB GPU; light: a GPU balanced falls behind on; cpu: no GPU")
    ap.add_argument("--device", choices=["cuda", "cpu"])
    ap.add_argument("--asr-model")
    ap.add_argument("--compute-type")
    ap.add_argument("--diarize", action=argparse.BooleanOptionalAction)
    ap.add_argument("--diarize-window-s", type=float)
    ap.add_argument("--speaker-threshold", type=float, default=0.7, help="cosine similarity that keeps a speaker id")
    ap.add_argument("--chunk-s", type=float, default=30.0)
    ap.add_argument("--db", default=os.environ.get("SPEECH_DB", "speech.sqlite"))
    ap.add_argument("--sync-s", type=float, default=5.0, help="seconds between pushes to Fiber")
    ap.add_argument("--max-videos", type=int, default=1, help="uploads transcribed at once, after every live stream that fits")
    ap.set_defaults(**PROFILES[ap.parse_known_args(argv)[0].profile])
    return ap.parse_args(argv)


def main() -> None:
    args = parse_args()
    token, fiber_url = os.environ.get("SPEECH_TOKEN"), os.environ.get("FIBER_URL")
    if not token or not fiber_url:
        sys.exit("FIBER_URL and SPEECH_TOKEN must be set: the box pushes to $FIBER_URL/speech/sync with the token")

    from .engine import Engine
    from .feed import ffmpeg_audio, live_video_id, vod_audio

    engine = Engine(args.device, args.asr_model, args.compute_type, args.diarize, args.speaker_threshold, args.diarize_window_s)
    manager = Manager(Store(args.db), engine, ffmpeg_audio, live_video_id, args.chunk_s, vod_audio)
    manager.resume()
    print(f"fiber-speech pushing to {fiber_url} every {args.sync_s:g} s: profile {args.profile}, {engine.model} on {args.device}, "
          f"diarization {'on' if args.diarize else 'off'}, resumed {len(manager.workers)} sessions", flush=True)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    try:
        Pusher(manager, poster(fiber_url, token), args.profile, max_videos=args.max_videos).run(args.sync_s, stop)
    except KeyboardInterrupt:
        pass
    finally:
        manager.shutdown()
