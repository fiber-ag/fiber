import Link from "next/link";
import { cookies } from "next/headers";
import { AdminLogin } from "@/components/SpeechControls";
import { VideoAddForm, VideoRunsRefresh } from "@/components/VideoRunControls";
import { ADMIN_COOKIE, adminToken, isAdmin } from "@/lib/admin";
import { pool } from "@/lib/db";
import { formatClock } from "@/lib/format";
import { listVideos, STATE_LABEL, VIDEOS_PAGE, waitingLine, type Origin, type VideoCard, type VideoState } from "@/lib/videos";
import { watchUrl } from "@/lib/video-runs";
import { thumbnailUrl } from "@/lib/youtube-player";

export const dynamic = "force-dynamic";
export const metadata = { title: "Videos · Fiber" };

const TONE: Record<VideoState, string> = { queued: "text-ink-soft", running: "text-ink", done: "text-bull", failed: "text-bear", cancelled: "text-ink-faint", no_captions: "text-ink-faint" };
const TABS: { origin: Origin | null; label: string; count: "all" | "link" | "listed" }[] = [
  { origin: null, label: "All", count: "all" },
  { origin: "link", label: "Added links", count: "link" },
  { origin: "listed", label: "Channel uploads", count: "listed" },
];
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

type Query = { origin: Origin | null; q: string; transcribed: boolean; show: number };
function href(query: Query, change: Partial<Query>): string {
  const next = { ...query, ...change };
  const p = new URLSearchParams();
  if (next.origin) p.set("from", next.origin);
  if (next.q) p.set("q", next.q);
  if (next.transcribed) p.set("transcribed", "1");
  if (next.show > VIDEOS_PAGE) p.set("show", String(next.show));
  return p.size ? `/videos?${p}` : "/videos";
}

function Card({ v }: { v: VideoCard }) {
  const waiting = waitingLine(v);
  const share = v.state === "running" && v.progress?.durationS ? Math.min(1, v.progress.readS / v.progress.durationS) : null;
  return (
    <li data-video={v.videoId} data-state={v.state}>
      <Link href={`/videos/${v.videoId}`} className="group block">
        <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-line bg-sunk">
          {/* eslint-disable-next-line @next/next/no-img-element -- YouTube's own small thumbnail; no resizing wanted */}
          <img src={thumbnailUrl(v.videoId)} alt="" loading="lazy" className={`size-full object-cover transition-opacity ${v.state === "done" ? "" : "opacity-70"}`} />
          {v.state !== "done" && (
            <span className={`absolute top-1.5 left-1.5 rounded-md bg-bg/95 px-1.5 py-0.5 text-[11px] font-semibold ${TONE[v.state]}`}>{STATE_LABEL[v.state]}</span>
          )}
          {v.durationS !== null && (
            <span className="absolute right-1.5 bottom-1.5 rounded-md bg-ink/85 px-1.5 py-0.5 font-mono text-[11px] font-medium text-bg">{formatClock(v.durationS)}</span>
          )}
          {share !== null && (
            <div className="absolute inset-x-0 bottom-0 h-1 bg-line" role="progressbar" aria-label="Transcribed" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
              <div className="h-full bg-live" style={{ width: `${share * 100}%` }} />
            </div>
          )}
        </div>
        <h3 className="mt-2.5 line-clamp-2 text-[14px] leading-snug font-medium text-ink group-hover:underline" title={v.title ?? undefined}>
          {v.title ?? watchUrl(v.videoId)}
        </h3>
        <p className="mt-1 truncate text-[12px] text-ink-faint">
          {[v.channel, v.publishedAt ? day(v.publishedAt) : null, v.origin === "link" ? "added link" : null].filter(Boolean).join(" · ")}
        </p>
        <p className={`mt-0.5 truncate text-[12px] ${v.state === "failed" ? "text-bear" : "text-ink-soft"}`} title={v.state === "failed" ? (v.error ?? undefined) : undefined}>
          {v.state === "done"
            ? [plural(v.claims, "claim"), v.by === "box" ? plural(v.speakers, "speaker") : "YouTube captions"].join(" · ")
            : waiting}
        </p>
      </Link>
    </li>
  );
}

/** Every video Fiber holds: links an admin added for the GPU box, and uploads of the channels it follows. */
export default async function VideosPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const query: Query = {
    origin: one("from") === "link" || one("from") === "listed" ? (one("from") as Origin) : null,
    q: one("q").trim().slice(0, 200),
    transcribed: one("transcribed") === "1",
    show: Math.min(Math.max(Number.parseInt(one("show"), 10) || VIDEOS_PAGE, VIDEOS_PAGE), 480),
  };
  const [{ videos, counts, more }, jar] = await Promise.all([
    listVideos(pool, { origin: query.origin, q: query.q || null, transcribed: query.transcribed, limit: query.show }),
    cookies(),
  ]);
  const admin = isAdmin(jar.get(ADMIN_COOKIE)?.value);
  const open = videos.some((v) => v.state === "running" || (v.origin === "link" && v.state === "queued"));
  const filtered = Boolean(query.q || query.transcribed || query.origin);

  return (
    <div className="space-y-5" data-videos>
      <div>
        <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">Videos</h1>
        <p className="mt-1 max-w-[70ch] text-[13px] text-ink-faint">
          Recorded YouTube videos Fiber has read. A link added here is transcribed on the GPU box with its speakers told apart and named; uploads of followed channels come in with YouTube&apos;s captions.
        </p>
      </div>

      {admin ? (
        <div className="overflow-hidden rounded-xl border border-line bg-bg [&>form]:border-b-0">
          <VideoAddForm />
        </div>
      ) : (
        adminToken() && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-surface px-4 py-3 text-[13px] text-ink-soft">
            <span>Sign in as admin to add a video.</span>
            <AdminLogin label="Log in to add videos" />
          </div>
        )
      )}

      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3 border-b border-line">
        <nav className="flex gap-1 overflow-x-auto [scrollbar-width:none]" aria-label="Where the video came from">
          {TABS.map((t) => {
            const on = query.origin === t.origin;
            return (
              <Link key={t.label} href={href(query, { origin: t.origin, show: VIDEOS_PAGE })} aria-current={on ? "page" : undefined} className={`-mb-px shrink-0 border-b-2 px-3 py-2 text-[13px] font-medium ${on ? "border-accent text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}>
                {t.label} <span className="tabular-nums text-ink-faint">{counts[t.count]}</span>
              </Link>
            );
          })}
        </nav>
        <div className="flex flex-wrap items-center gap-3 pb-2 text-[13px]">
          <Link href={href(query, { transcribed: !query.transcribed, show: VIDEOS_PAGE })} aria-pressed={query.transcribed} role="button" className={`rounded-full border px-2.5 py-1 font-medium ${query.transcribed ? "border-ink text-ink" : "border-line text-ink-soft hover:text-ink"}`}>
            With a transcript
          </Link>
          <form action="/videos" className="flex items-center gap-2" role="search">
            {query.origin && <input type="hidden" name="from" value={query.origin} />}
            {query.transcribed && <input type="hidden" name="transcribed" value="1" />}
            <label htmlFor="videos-q" className="sr-only">
              Search videos
            </label>
            <input id="videos-q" name="q" type="search" defaultValue={query.q} placeholder="Search title or channel" className="w-52 rounded-md border border-line bg-bg px-2 py-1 text-[13px]" />
          </form>
        </div>
      </div>

      {videos.length === 0 ? (
        <p className="rounded-xl border border-line bg-bg p-6 text-[14px] text-ink-soft">
          {filtered ? (
            <>
              No video matches. <Link href="/videos" className="text-accent hover:underline">Show all videos</Link>
            </>
          ) : admin ? (
            "No videos yet. Paste a YouTube link above to transcribe a recording."
          ) : (
            "No videos yet. An admin can add a YouTube link here to transcribe a recording."
          )}
        </p>
      ) : (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-x-5 gap-y-7">
          {videos.map((v) => (
            <Card key={v.videoId} v={v} />
          ))}
        </ul>
      )}
      {more && (
        <div className="flex justify-center">
          <Link href={href(query, { show: query.show + VIDEOS_PAGE })} scroll={false} className="rounded-md border border-line px-4 py-2 text-[13px] font-semibold text-ink-soft hover:text-ink">
            Show more
          </Link>
        </div>
      )}
      {open && <VideoRunsRefresh />}
    </div>
  );
}
