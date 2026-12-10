import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass
from typing import NamedTuple

import numpy as np

SCHEMA = """
create table if not exists sessions (
  id          text primary key,
  url         text not null,
  video_id    text not null,
  status      text not null check (status in ('starting', 'live', 'stopped', 'error')),
  error       text,
  started_at  real,
  model       text not null,
  diarization integer not null,
  created_at  real not null,
  source_id   text,
  acked_seq   integer not null default 0,
  delivered   integer not null default 0,
  kind        text not null default 'live'
);
create table if not exists segments (
  session_id text not null references sessions,
  seq        integer not null,
  t0         real not null,
  t1         real not null,
  text       text not null,
  speaker    text,
  primary key (session_id, seq)
);
create table if not exists voices (
  session_id text not null references sessions,
  speaker    text not null,
  embedding  blob not null,
  n          integer not null,
  primary key (session_id, speaker)
);
"""

ACTIVE = ("starting", "live")


class Segment(NamedTuple):
    t0: float
    t1: float
    text: str
    speaker: str | None = None


@dataclass(frozen=True)
class Session:
    id: str
    url: str
    video_id: str
    status: str
    error: str | None
    started_at: float | None
    model: str
    diarization: bool
    source_id: str | None
    acked_seq: int
    last_seq: int
    last_t1: float
    kind: str


class Store:
    """Sessions and their segments. seq is per session, gapless and increasing, so Fiber's ack is a cursor: everything up to it is stored there."""

    def __init__(self, path: str):
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.execute("pragma journal_mode = wal")
        self.db.executescript(SCHEMA)
        self.lock = threading.Lock()
        cols = {r[1] for r in self.db.execute("pragma table_info(sessions)")}
        if "source_id" not in cols:
            # A session from before push has no source to report it under, so it is not resumed.
            self.db.execute("alter table sessions add column source_id text")
            self.db.execute("update sessions set status = 'stopped' where status in (?, ?)", ACTIVE)
        if "acked_seq" not in cols:
            self.db.execute("alter table sessions add column acked_seq integer not null default 0")
        if "delivered" not in cols:
            self.db.execute("alter table sessions add column delivered integer not null default 0")
        if "kind" not in cols:
            self.db.execute("alter table sessions add column kind text not null default 'live'")

    def create(self, url: str, video_id: str, model: str, diarization: bool, source_id: str | None = None,
               kind: str = "live", started_at: float | None = None) -> str:
        sid = str(uuid.uuid4())
        with self.lock:
            self.db.execute(
                """insert into sessions (id, url, video_id, status, model, diarization, created_at, source_id, kind, started_at)
                   values (?, ?, ?, 'starting', ?, ?, ?, ?, ?, ?)""",
                (sid, url, video_id, model, int(diarization), time.time(), source_id, kind, started_at),
            )
        return sid

    def get(self, sid: str) -> Session | None:
        with self.lock:
            row = self.db.execute(
                """select s.id, s.url, s.video_id, s.status, s.error, s.started_at, s.model, s.diarization,
                          s.source_id, s.acked_seq, coalesce(max(g.seq), 0), coalesce(max(g.t1), 0), s.kind
                   from sessions s left join segments g on g.session_id = s.id
                   where s.id = ? group by s.id""",
                (sid,),
            ).fetchone()
        return None if row is None else Session(*row[:7], bool(row[7]), *row[8:])

    def active(self, url: str | None = None) -> list[str]:
        with self.lock:
            rows = self.db.execute(
                "select id from sessions where status in (?, ?) and (? is null or url = ?) order by created_at",
                (*ACTIVE, url, url),
            ).fetchall()
        return [r[0] for r in rows]

    def active_sources(self) -> set[str]:
        with self.lock:
            rows = self.db.execute(
                "select source_id from sessions where status in (?, ?) and source_id is not null and kind = 'live'", ACTIVE).fetchall()
        return {r[0] for r in rows}

    def active_videos(self) -> int:
        with self.lock:
            return self.db.execute("select count(*) from sessions where status in (?, ?) and kind = 'video'", ACTIVE).fetchone()[0]

    def has_video(self, video_id: str) -> bool:
        """An upload already transcribed, running, or not yet reported: Fiber keeps offering it until its final status lands.
        Only a failure Fiber has acked frees it for another attempt."""
        with self.lock:
            return self.db.execute(
                "select 1 from sessions where video_id = ? and kind = 'video' and (status <> 'error' or not delivered)",
                (video_id,)).fetchone() is not None

    def undelivered(self) -> list[str]:
        """Sessions Fiber has not yet stored in full: still running, or a final status or segments not acked."""
        with self.lock:
            rows = self.db.execute("select id from sessions where source_id is not null and not delivered order by created_at").fetchall()
        return [r[0] for r in rows]

    def update(self, sid: str, **fields) -> None:
        cols = ", ".join(f"{k} = ?" for k in fields)
        with self.lock:
            self.db.execute(f"update sessions set {cols} where id = ?", (*fields.values(), sid))

    def append(self, sid: str, segments: list[Segment]) -> int:
        with self.lock:
            self.db.execute("begin immediate")
            try:
                last = self.db.execute("select coalesce(max(seq), 0) from segments where session_id = ?", (sid,)).fetchone()[0]
                self.db.executemany(
                    "insert into segments (session_id, seq, t0, t1, text, speaker) values (?, ?, ?, ?, ?, ?)",
                    [(sid, last + i, *s) for i, s in enumerate(segments, 1)],
                )
                self.db.execute("commit")
            except BaseException:
                self.db.execute("rollback")
                raise
        return last + len(segments)

    def segments(self, sid: str, after: int, limit: int) -> list[dict]:
        with self.lock:
            rows = self.db.execute(
                "select seq, t0, t1, text, speaker from segments where session_id = ? and seq > ? order by seq limit ?",
                (sid, after, limit),
            ).fetchall()
        return [dict(zip(("seq", "t0", "t1", "text", "speaker"), r)) for r in rows]

    def save_voices(self, sid: str, voices: dict[str, tuple[np.ndarray, int]]) -> None:
        """Each voice's registry centroid (float32) and how many diarization windows it was heard in."""
        with self.lock:
            self.db.executemany(
                """insert into voices (session_id, speaker, embedding, n) values (?, ?, ?, ?)
                   on conflict (session_id, speaker) do update set embedding = excluded.embedding, n = excluded.n""",
                [(sid, label, np.asarray(c, dtype=np.float32).tobytes(), n) for label, (c, n) in voices.items()],
            )

    def load_voices(self, sid: str) -> dict[str, tuple[np.ndarray, int]]:
        with self.lock:
            rows = self.db.execute("select speaker, embedding, n from voices where session_id = ?", (sid,)).fetchall()
        return {label: (np.frombuffer(blob, dtype=np.float32).astype(np.float64), n) for label, blob, n in rows}

    def voices(self, sid: str) -> list[dict]:
        voices = self.load_voices(sid)
        return [{"speaker": label, "n": voices[label][1], "embedding": [float(x) for x in voices[label][0]]}
                for label in sorted(voices, key=lambda l: (len(l), l))]
