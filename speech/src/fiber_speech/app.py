import argparse
import copy
import hmac
import logging
import os
import sys
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException, Query
from pydantic import BaseModel

from .sessions import Full, Manager
from .store import Session, Store


# Settings per hardware class; any flag given alongside --profile overrides that one setting.
PROFILES = {
    "max": {"device": "cuda", "asr_model": "large-v3", "compute_type": "float16", "diarize": True, "diarize_window_s": 60.0},
    "balanced": {"device": "cuda", "asr_model": "large-v3-turbo", "compute_type": "int8_float16", "diarize": True, "diarize_window_s": 60.0},
    "light": {"device": "cuda", "asr_model": "large-v3-turbo", "compute_type": "int8_float16", "diarize": True, "diarize_window_s": 30.0},
    "cpu": {"device": "cpu", "asr_model": "small", "compute_type": "int8", "diarize": False, "diarize_window_s": 60.0},
}


class QuietPolls(logging.Filter):
    """Clients poll the GET endpoints every second or two, so only failed GETs reach the access log."""

    def filter(self, record: logging.LogRecord) -> bool:
        _, method, _, _, status = record.args
        return method != "GET" or status >= 400


def log_config() -> dict:
    import uvicorn.config

    config = copy.deepcopy(uvicorn.config.LOGGING_CONFIG)
    config["formatters"]["default"]["fmt"] = "%(levelname)s %(message)s"
    config["formatters"]["access"]["fmt"] = "%(request_line)s -> %(status_code)s"
    config["filters"] = {"quiet_polls": {"()": QuietPolls}}
    config["handlers"]["access"]["filters"] = ["quiet_polls"]
    return config


class StartRequest(BaseModel):
    url: str
    start: Literal["live_edge"] = "live_edge"


def session_json(s: Session) -> dict:
    return {
        "id": s.id,
        "url": s.url,
        "video_id": s.video_id,
        "status": s.status,
        "error": s.error,
        "started_at": s.started_at and datetime.fromtimestamp(s.started_at, UTC).isoformat(),
        "last_seq": s.last_seq,
        "model": s.model,
        "diarization": s.diarization,
    }


def create_app(manager: Manager, token: str, profile: str = "custom") -> FastAPI:
    expected = f"Bearer {token}".encode()

    def authorized(authorization: str = Header("")) -> None:
        if not hmac.compare_digest(authorization.encode(), expected):
            raise HTTPException(401, "bad or missing bearer token")

    def found(sid: str) -> Session:
        s = manager.store.get(sid)
        if s is None:
            raise HTTPException(404, "no such session")
        return s

    app = FastAPI(title="fiber-speech")
    api = APIRouter(dependencies=[Depends(authorized)])

    @app.get("/health")
    def health() -> dict:
        rtf = manager.rtf()
        return {**manager.engine.info(), "profile": profile, "active_sessions": len(manager.workers),
                "rtf": rtf and round(rtf, 3), "capacity": manager.capacity()}

    @api.post("/sessions")
    def start(req: StartRequest) -> dict:
        try:
            return {"id": manager.start(req.url)}
        except ValueError as err:
            print(f"rejected: {err}", flush=True)
            raise HTTPException(400, str(err)) from err
        except Full as err:
            print(f"rejected {req.url}: {err}", flush=True)
            raise HTTPException(503, str(err)) from err

    @api.get("/sessions/{sid}")
    def get(sid: str) -> dict:
        return session_json(found(sid))

    @api.get("/sessions/{sid}/segments")
    def segments(sid: str, after: int = Query(0, ge=0), limit: int = Query(500, ge=1, le=5000)) -> list[dict]:
        found(sid)
        return manager.store.segments(sid, after, limit)

    @api.get("/sessions/{sid}/voices")
    def voices(sid: str) -> list[dict]:
        found(sid)
        return manager.store.voices(sid)

    @api.post("/sessions/{sid}/stop")
    def stop(sid: str) -> dict:
        found(sid)
        manager.stop(sid)
        return session_json(found(sid))

    app.include_router(api)
    return app


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(prog="fiber-speech", description="Serve live YouTube transcripts with speaker labels.")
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
    ap.add_argument("--host", default=os.environ.get("SPEECH_HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int, default=8100)
    ap.set_defaults(**PROFILES[ap.parse_known_args(argv)[0].profile])
    return ap.parse_args(argv)


def main() -> None:
    args = parse_args()
    token = os.environ.get("SPEECH_TOKEN")
    if not token:
        sys.exit("SPEECH_TOKEN is not set: every client must send it as a bearer token")

    import uvicorn

    from .engine import Engine
    from .feed import ffmpeg_audio, live_video_id

    engine = Engine(args.device, args.asr_model, args.compute_type, args.diarize, args.speaker_threshold, args.diarize_window_s)
    manager = Manager(Store(args.db), engine, ffmpeg_audio, live_video_id, args.chunk_s)
    manager.resume()
    print(f"fiber-speech on {args.host}:{args.port}: profile {args.profile}, {engine.model} on {args.device}, diarization {'on' if args.diarize else 'off'}, "
          f"resumed {len(manager.workers)} sessions", flush=True)
    try:
        uvicorn.run(create_app(manager, token, args.profile), host=args.host, port=args.port, log_config=log_config())
    finally:
        manager.shutdown()
