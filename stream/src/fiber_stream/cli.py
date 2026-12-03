import argparse
import os
import signal
import sys
import time

import psycopg

from .asr import DEFAULT_MODEL, place, transcribe
from .feed import Feed, ffmpeg_audio, resolve


def main() -> None:
    ap = argparse.ArgumentParser(prog="fiber-stream", description="Transcribe a YouTube live stream into stream_segments.")
    ap.add_argument("url")
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--chunk-s", type=float, default=30.0)
    args = ap.parse_args()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))

    with psycopg.connect(os.environ.get("DATABASE_URL", "postgres://theo@localhost:5432/fiber"), autocommit=True) as db:
        row = db.execute("select id from sources where kind = 'stream' and url = %s", [args.url]).fetchone()
        if row is None:
            sys.exit(f"no stream source has url {args.url}: add it to registry/sources.json and run `pnpm fiber seed`")
        info = resolve(args.url)
        session = db.execute(
            """insert into stream_sessions (source_id, video_id, status, asr_model)
               values (%s, %s, 'starting', %s) returning id""",
            [row[0], info["id"], args.model],
        ).fetchone()[0]
        print(f"session {session}: {row[0]} {info['id']} live={info.get('is_live')} model={args.model}", flush=True)

        feed = Feed(lambda: ffmpeg_audio(args.url), args.chunk_s)
        status, error, live = "stopped", None, False
        try:
            for chunk in feed:
                if not live:
                    live = True
                    db.execute("update stream_sessions set started_at = to_timestamp(%s), status = 'live' where id = %s",
                               [feed.started_at, session])
                tic = time.perf_counter()
                segments = place(chunk.t0, chunk.seconds, transcribe(chunk.pcm, args.model))
                took = time.perf_counter() - tic
                with db.cursor() as cur:
                    cur.executemany("insert into stream_segments (session_id, t0, t1, text) values (%s, %s, %s, %s)",
                                    [(session, *s) for s in segments])
                newest = segments[-1].t1 if segments else chunk.t0 + chunk.seconds
                print(f"t={chunk.t0:7.1f}s {len(segments):2d} segments  asr {took:4.1f}s RTF {took / chunk.seconds:.3f}  "
                      f"lag {time.time() - feed.started_at - newest:5.1f}s  reconnects {feed.reconnects}", flush=True)
        except (KeyboardInterrupt, SystemExit):
            pass
        except Exception as err:
            status, error = "error", repr(err)
            raise
        finally:
            db.execute("update stream_sessions set status = %s, error = %s where id = %s", [status, error, session])
            print(f"session {session}: {status}", flush=True)
