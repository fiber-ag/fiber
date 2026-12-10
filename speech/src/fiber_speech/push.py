import json
import threading
import time
import traceback
import urllib.request
from collections.abc import Callable
from datetime import UTC, datetime

from .sessions import Full, Manager

FINAL = ("stopped", "error")
BATCH = 500
PROBE_EVERY_S = 60.0

Post = Callable[[dict], dict]


def poster(fiber_url: str, token: str, timeout: float = 30.0) -> Post:
    url = fiber_url.rstrip("/") + "/speech/sync"

    def post(body: dict) -> dict:
        req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST", headers={
            "Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return json.load(res)

    return post


class Pusher:
    """Dials out to Fiber, which cannot reach this box: each sync sends what Fiber has not acked and gets back what to run.

    SQLite is the outbox. A session's segments past its acked seq are resent until Fiber acks them, so a lost request or
    response costs nothing but a retry. A session's final status is withheld until the request that carries its last
    segment, because Fiber flushes a session's last window as soon as it reads it stopped.
    """

    def __init__(self, manager: Manager, post: Post, profile: str, clock: Callable[[], float] = time.monotonic, max_videos: int = 1):
        self.manager, self.post, self.profile, self.clock, self.max_videos = manager, post, profile, clock, max_videos
        self.probed: dict[str, float] = {}
        self.refused: dict[str, dict] = {}

    def host(self) -> dict:
        info, rtf = self.manager.engine.info(), self.manager.rtf()
        return {"profile": self.profile, "device": info["device"], "asr": info["models"]["asr"],
                "diarization": info["models"]["diarization"], "active_sessions": len(self.manager.workers),
                "capacity": self.manager.capacity(), "rtf": rtf and round(rtf, 3)}

    def session(self, sid: str) -> dict:
        store = self.manager.store
        # A starting video session's started_at is Fiber's guess until the upload is opened, so it is sent once live.
        s = store.get(sid)  # read before the segments: a session reads final only once its last segment is written
        segments = store.segments(sid, s.acked_seq, BATCH)
        last = segments[-1]["seq"] if segments else s.acked_seq
        return {"id": s.id, "source_id": s.source_id, "video_id": s.video_id, "kind": s.kind,
                "status": s.status if s.status not in FINAL or last == s.last_seq else "live",
                "error": s.error, "started_at": datetime.fromtimestamp(s.started_at, UTC).isoformat() if s.started_at and s.status != "starting" else None,
                "model": s.model, "diarization": s.diarization, "segments": segments, "voices": store.voices(sid)}

    def request(self) -> dict:
        return {"host": self.host(), "sessions": [self.session(sid) for sid in self.manager.store.undelivered()],
                "refused": list(self.refused.values())}

    def tick(self) -> None:
        req = self.request()
        res = self.post(req)
        store = self.manager.store
        for s in req["sessions"]:
            acked = res["acked"].get(s["id"])
            if acked is None:
                continue
            fields = {"acked_seq": max(acked, store.get(s["id"]).acked_seq)}
            if s["status"] in FINAL and acked >= (s["segments"][-1]["seq"] if s["segments"] else 0):
                fields["delivered"] = 1
            store.update(s["id"], **fields)
        for sid in res["stop"]:
            if store.get(sid):
                self.manager.stop(sid)
        self.reconcile(res["streams"], res.get("videos", []))

    def reconcile(self, streams: list[dict], videos: list[dict] = ()) -> None:
        """Starts a session for each wanted source that is live, in Fiber's tier order, so higher tiers hold the GPU first,
        then uploads in Fiber's order with what is left."""
        wanted = {s["source_id"] for s in streams}
        self.refused = {k: v for k, v in self.refused.items() if k in wanted}
        active = self.manager.store.active_sources()
        for s in streams:
            src = s["source_id"]
            if src in active:
                self.refused.pop(src, None)
                continue
            # ponytail: probes run inline, so a round of slow yt-dlp probes delays the next push; thread them if that bites.
            if self.clock() - self.probed.get(src, float("-inf")) < PROBE_EVERY_S:
                continue
            self.probed[src] = self.clock()
            try:
                sid = self.manager.start(s["url"], src)
                self.refused.pop(src, None)
                print(f"{src}: started {sid[:8]}", flush=True)
            except ValueError as err:
                reason = "not_live" if " is not live" in str(err) else "error"
                self.refused[src] = {"source_id": src, "reason": reason, "message": str(err)}
            except Full as err:
                self.refused[src] = {"source_id": src, "reason": "full", "message": str(err)}
                break
            except Exception as err:
                self.refused[src] = {"source_id": src, "reason": "error", "message": repr(err)}
        self.start_videos(videos)

    def start_videos(self, videos: list[dict]) -> None:
        # Live streams come first: no upload starts while a wanted stream's last try found the GPU full.
        # ponytail: a running video is not preempted when a live stream later needs the GPU; the stream waits for it to
        # end. Stop the video and resume it at its last t1 once the stream ends if that wait bites.
        if any(r["reason"] == "full" for r in self.refused.values()):
            return
        store, running = self.manager.store, self.manager.store.active_videos()
        for v in videos:
            if running >= self.max_videos:
                return
            if store.has_video(v["video_id"]):
                continue
            at = v.get("published_at")
            try:
                sid = self.manager.start(v["url"], v["source_id"], video_id=v["video_id"],
                                         started_at=at and datetime.fromisoformat(at).timestamp())
            except Full:
                return
            running += 1
            print(f"{v['source_id']}: started {sid[:8]} for video {v['video_id']}", flush=True)

    def run(self, every_s: float, stop: threading.Event) -> None:
        while not stop.is_set():
            tic = time.monotonic()
            try:
                self.tick()
            except OSError as err:
                print(f"sync failed: {err}", flush=True)
            except Exception:
                traceback.print_exc()
            stop.wait(max(0.0, every_s - (time.monotonic() - tic)))
