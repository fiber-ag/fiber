"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Avatar } from "./Avatar";
import { entityHref, formatAgo, idType, sourceName } from "@/lib/format";
import { METHOD_LABEL, nameFlags, proofLine, resolveSpeaker, speakerKey, type FeedSpeaker, type FeedTurn, type BoxState, type SessionQuality } from "@/lib/stream-feed";
import { LogoSpinner } from "./LogoSpinner";

type Props = {
  initialTurns: FeedTurn[];
  initialSpeakers: FeedSpeaker[];
  sources: { id: string; name: string }[];
  source: string | null;
  /** Database time the page was read at; speaker changes after it come through the live route. */
  since: string;
  box: BoxState;
  pageSize: number;
  /** Naming quality of each source's newest session, as of when the page was read. */
  quality: SessionQuality[];
};

const withSpeakers = (cur: Map<string, FeedSpeaker>, xs: FeedSpeaker[]) => {
  if (xs.length === 0) return cur;
  const next = new Map(cur);
  for (const s of xs) next.set(speakerKey(s.sessionId, s.label), s);
  return next;
};

/** Every transcript turn the stream box pushes, as a card, newest on top; new ones slide in as they land. */
export function StreamFeed({ initialTurns, initialSpeakers, sources, source, since, box: initialBox, pageSize, quality }: Props) {
  const [turns, setTurns] = useState(initialTurns);
  const [speakers, setSpeakers] = useState(() => withSpeakers(new Map(), initialSpeakers));
  const [fresh, setFresh] = useState<Set<number>>(new Set());
  const [box, setBox] = useState(initialBox);
  const [hasMore, setHasMore] = useState(initialTurns.length === pageSize);
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const sentinel = useRef<HTMLDivElement>(null);
  const names = useMemo(() => new Map(sources.map((s) => [s.id, s.name])), [sources]);
  const newest = initialTurns[0]?.id ?? 0;
  const oldest = turns.at(-1)?.id;

  useEffect(() => {
    const p = new URLSearchParams({ after: String(newest), since });
    if (source) p.set("source", source);
    const es = new EventSource(`/api/streams/live?${p}`);
    es.addEventListener("box", (ev) => setBox(JSON.parse((ev as MessageEvent).data)));
    es.addEventListener("speakers", (ev) => setSpeakers((cur) => withSpeakers(cur, JSON.parse((ev as MessageEvent).data))));
    es.addEventListener("turns", (ev) => {
      const add: FeedTurn[] = JSON.parse((ev as MessageEvent).data);
      setTurns((cur) => {
        const seen = new Set(cur.map((t) => t.id));
        return [...add.filter((t) => !seen.has(t.id)).reverse(), ...cur];
      });
      setFresh(new Set(add.map((t) => t.id)));
    });
    return () => es.close();
  }, [source, since, newest]);

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(tick);
  }, []);

  // Endless scroll: the next page loads while the reader is still a screen or so above the end.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasMore || loading || !oldest) return;
    const io = new IntersectionObserver(
      async ([e]) => {
        if (!e.isIntersecting) return;
        io.disconnect();
        setLoading(true);
        try {
          const p = new URLSearchParams({ before: String(oldest) });
          if (source) p.set("source", source);
          const page: { turns: FeedTurn[]; speakers: FeedSpeaker[] } = await (await fetch(`/api/streams/feed?${p}`)).json();
          setSpeakers((cur) => withSpeakers(cur, page.speakers));
          setTurns((cur) => {
            const seen = new Set(cur.map((t) => t.id));
            return [...cur, ...page.turns.filter((t) => !seen.has(t.id))];
          });
          setHasMore(page.turns.length === pageSize);
        } finally {
          setLoading(false);
        }
      },
      { rootMargin: "1200px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loading, oldest, source, pageSize]);

  return (
    <div className="mx-auto max-w-[960px]">
      <header className="flex items-center justify-between gap-4">
        <h1 className="text-[26px] leading-tight font-light tracking-[-0.02em] text-ink sm:text-[28px]">Streams</h1>
        <BoxPill box={box} now={now} />
      </header>

      {box.blocked.length > 0 && (
        <p role="status" className="mt-4 rounded-xl border border-line bg-bg p-4 text-[13px] leading-5 text-warn" suppressHydrationWarning>
          {box.blocked.map((b) => `YouTube has refused the box's lookups of ${sourceName(b.sourceId)} since ${formatAgo(b.since, now)}.`).join(" ")}{" "}
          <span className="text-ink-soft">Nothing new is transcribed from there until it answers again; the box asks less and less often, at most every 2 hours.</span>
        </p>
      )}

      {sources.length > 1 && (
        <nav className="mt-4 flex flex-wrap gap-2" aria-label="Filter by stream">
          <Chip href="/streams" active={!source}>
            All
          </Chip>
          {sources.map((s) => (
            <Chip key={s.id} href={`/streams?source=${encodeURIComponent(s.id)}`} active={source === s.id}>
              {s.name}
            </Chip>
          ))}
        </nav>
      )}

      {quality.length > 0 && (
        <section className="mt-4 divide-y divide-line rounded-xl border border-line bg-bg" aria-label="Naming quality">
          {quality.map((q) => (
            <QualityRow key={q.sessionId} q={q} source={names.get(q.sourceId) ?? q.sourceId} />
          ))}
        </section>
      )}

      {turns.length === 0 ? (
        <p className="py-16 text-center text-[15px] text-ink-soft">Nothing from the box in the last 24 hours.</p>
      ) : (
        <div className="mt-5 space-y-3">
          {turns.map((t) => (
            <TurnCard key={t.id} turn={t} speakers={speakers} source={names.get(t.sourceId) ?? t.sourceId} now={now} fresh={fresh.has(t.id)} />
          ))}
          <div ref={sentinel} className="py-6 text-center text-[13px] text-ink-faint">
            {loading ? <span className="inline-flex items-center gap-2"><LogoSpinner size={20} label="" />Loading…</span> : hasMore ? "" : "That's everything."}
          </div>
        </div>
      )}
    </div>
  );
}

const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "–");
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One session's naming at a glance: how much of what was said has a name, a person, and how many names need a look. */
function QualityRow({ q, source }: { q: SessionQuality; source: string }) {
  const how = [
    q.caption && `${q.caption} from captions`,
    q.transcript && `${q.transcript} from the transcript`,
    q.voice && `${q.voice} by voice`,
    q.human && `${q.human} set by hand`,
    q.unnamed && plural(q.unnamed, "voice unnamed", "voices unnamed"),
    q.promo && `${plural(q.promo, "promo turn", "promo turns")} left out`,
  ].filter(Boolean);
  return (
    <div className="p-4">
      <p className="flex items-baseline justify-between gap-3 text-[13px]">
        <span className="truncate font-semibold text-ink">{source}</span>
        <span className="shrink-0 text-ink-faint">{q.live ? "Current session" : "Last session"} · {plural(q.turns, "turn", "turns")}</span>
      </p>
      <dl className="mt-3 grid grid-cols-3 gap-4">
        <Stat value={pct(q.named, q.turns)} label="of turns have a named speaker" />
        <Stat value={pct(q.linked, q.turns)} label="are linked to a person" />
        <Stat value={String(q.review)} label={q.review === 1 ? "name to review" : "names to review"} warn={q.review > 0} />
      </dl>
      {how.length > 0 && <p className="mt-3 text-[12px] leading-5 text-ink-faint">{how.join(" · ")}</p>}
    </div>
  );
}

function Stat({ value, label, warn = false }: { value: string; label: string; warn?: boolean }) {
  return (
    <div>
      <dd className={`text-[20px] font-semibold leading-6 tabular-nums ${warn ? "text-warn" : "text-ink"}`}>{value}</dd>
      <dt className="mt-0.5 text-[12px] leading-4 text-ink-faint">{label}</dt>
    </div>
  );
}

function TurnCard({ turn: t, speakers, source, now, fresh }: { turn: FeedTurn; speakers: Map<string, FeedSpeaker>; source: string; now: number; fresh: boolean }) {
  const [open, setOpen] = useState(false);
  const who = resolveSpeaker(t.sessionId, t.label, speakers);
  const href = who.entityId ? entityHref({ id: who.entityId, type: idType(who.entityId) }) : null;
  const proof = who.proof;
  const flags = proof ? nameFlags(proof) : [];
  return (
    <article className={`rounded-xl border border-line bg-bg p-4 ${fresh ? "feed-in" : ""} ${who.promo ? "opacity-60" : ""}`} data-turn={t.id}>
      <header className="flex items-center gap-3">
        <Avatar name={who.name} image={who.image} fallback={who.avatar} className="size-9 text-[12px]" />
        <div className="min-w-0 flex-1 text-[14px] leading-5">
          <p className="flex min-w-0 items-baseline gap-1.5">
            {href ? (
              <Link href={href} className="truncate font-semibold text-ink hover:underline">
                {who.name}
              </Link>
            ) : (
              <span className="truncate font-semibold text-ink">{who.name}</span>
            )}
            <span className="shrink-0 text-ink-faint">·</span>
            <span className="truncate text-ink-faint">{source}</span>
            <span className="shrink-0 text-ink-faint">·</span>
            <time dateTime={t.at} title={new Date(t.at).toLocaleString()} className="shrink-0 text-ink-faint" suppressHydrationWarning>
              {formatAgo(t.at, now)}
            </time>
          </p>
          {/* Who they are, or the first reason the name needs a look. */}
          {who.promo ? (
            <p className="truncate text-[13px] text-ink-faint">Promo or channel ident, not a speaker</p>
          ) : who.role ? (
            <p className="truncate text-[13px] text-ink-soft">{who.role}</p>
          ) : (
            flags[0] && <p className="truncate text-[13px] text-warn">{flags[0]}</p>
          )}
        </div>
        {proof && (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="shrink-0 rounded-full border border-line px-2.5 py-1 text-[12px] font-medium text-ink-soft transition-colors hover:text-ink"
          >
            {proof.method ? METHOD_LABEL[proof.method] : "Name"}
          </button>
        )}
      </header>
      {proof && open && (
        <div className="mt-3 space-y-2 rounded-xl bg-sunk p-3 text-[13px] leading-5">
          <p className="text-ink-soft">{proofLine(proof)}</p>
          {proof.caption && (
            // eslint-disable-next-line @next/next/no-img-element -- a small crop served from our own route; no resizing wanted
            <img src={proof.caption} alt={`The broadcast picture whose caption names ${who.name}`} className="w-full rounded-lg border border-line" />
          )}
          {/* The crop already shows a caption's words. */}
          {proof.evidence && !proof.caption && <blockquote className="border-l-2 border-line pl-2.5 text-ink">{proof.evidence}</blockquote>}
          {flags.length > 0 && <p className="text-warn">{flags.join(" · ")}</p>}
        </div>
      )}
      <p className={`mt-2.5 text-[15px] leading-[1.55] text-ink ${who.promo ? "line-clamp-1" : ""}`}>{t.text}</p>
    </article>
  );
}

function BoxPill({ box, now }: { box: BoxState; now: number }) {
  if (box.online) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-[12px] font-medium text-ink-soft">
        <span className="relative flex size-2">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-bull opacity-60" />
          <span className="relative inline-flex size-2 rounded-full bg-bull" />
        </span>
        Live
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-[12px] text-ink-faint" suppressHydrationWarning>
      <span className="inline-flex size-2 rounded-full bg-ink-faint/50" />
      Box offline{box.seenAt ? ` · seen ${formatAgo(box.seenAt, now)}` : ""}
    </span>
  );
}

function Chip({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={`rounded-full px-3 py-1 text-[13px] font-medium transition-colors ${active ? "bg-ink text-bg" : "bg-sunk text-ink-soft hover:text-ink"}`}
    >
      {children}
    </Link>
  );
}
