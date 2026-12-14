import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { cache } from "react";
import { ClaimCard } from "@/components/ClaimCard";
import { AdminLogin } from "@/components/SpeechControls";
import { VideoCancel, VideoQueue, VideoRemove, VideoRunsRefresh } from "@/components/VideoRunControls";
import { SeekButton, VideoSpeakers, VideoTranscript, type VideoPerson, type VideoTurn } from "@/components/VideoView";
import { ADMIN_COOKIE, adminToken, isAdmin } from "@/lib/admin";
import { claimsByIds } from "@/lib/claims";
import { pool } from "@/lib/db";
import { entityHref, formatAgo, formatClock, idType } from "@/lib/format";
import { METHOD_LABEL, nameFlags, proofLine, resolveSpeaker, speakerKey } from "@/lib/stream-feed";
import { speakersFor } from "@/lib/streams";
import { watchUrl } from "@/lib/video-runs";
import { readableTurns, talkBySpeaker } from "@/lib/video-transcript";
import { getVideo, STATE_LABEL, videoClaimTimes, videoSegments, waitingLine, type VideoDetail, type VideoState } from "@/lib/videos";
import { embedUrl, PLAYER_FRAME_ID } from "@/lib/youtube-player";

export const dynamic = "force-dynamic";

// One read per request even though the metadata and the page both ask.
const video = cache((id: string) => getVideo(pool, id));
const TONE: Record<VideoState, string> = { queued: "text-ink-soft", running: "text-ink", done: "text-bull", failed: "text-bear", cancelled: "text-ink-faint" };
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const v = await video((await params).id).catch(() => null);
  return { title: `${v?.title ?? "Video"} · Fiber` };
}

const TABS = ["transcript", "claims", "about"] as const;
type Tab = (typeof TABS)[number];

/** Why there is nothing to read yet, and for an admin the one thing that can be done about it. */
function Waiting({ v, admin }: { v: VideoDetail; admin: boolean }) {
  const share = v.state === "running" && v.progress?.durationS ? Math.min(1, v.progress.readS / v.progress.durationS) : null;
  const again = v.state === "failed" || v.state === "cancelled";
  return (
    <div className="space-y-3 rounded-xl border border-line bg-bg p-5" data-video-waiting={v.state}>
      <p className="text-[15px] font-medium text-ink">{waitingLine(v)}.</p>
      {share !== null && (
        <div className="h-1.5 max-w-md overflow-hidden rounded-full bg-line" role="progressbar" aria-label="Transcribed" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
          <div className="h-full bg-live" style={{ width: `${share * 100}%` }} />
        </div>
      )}
      {(v.state === "running" || v.state === "queued") && (
        <p className="max-w-[65ch] text-[13px] text-ink-soft">
          The transcript appears here once the whole recording is read and its speakers are told apart. This page refreshes by itself.
        </p>
      )}
      {again && (
        <p className="max-w-[65ch] text-[13px] text-ink-soft" data-video-next>
          {v.state === "cancelled"
            ? "The run was cancelled. Trying again puts it back in the queue for the GPU box."
            : "The GPU box tried it three times and will not try again by itself. Trying again puts it back in the queue with three fresh tries."}
        </p>
      )}
      {admin && again && <VideoQueue videoId={v.videoId} label="Try again" />}
      {admin && again && <VideoRemove videoId={v.videoId} then="/videos" />}
      {!admin && again && adminToken() && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-ink-soft">
          <span>Only an admin can do that.</span>
          <AdminLogin label="Log in to try again" />
        </div>
      )}
      {v.error && v.state !== "cancelled" && (
        <details className="max-w-[80ch] text-[12px] text-ink-faint">
          <summary className="cursor-pointer select-none hover:text-ink-soft">{v.state === "failed" ? "What the last try reported" : "What the last try reported, before this one"}</summary>
          <p className="mt-1.5 break-words text-ink-soft">{v.error}</p>
        </details>
      )}
      {admin && (v.state === "queued" || v.state === "running") && <VideoCancel videoId={v.videoId} running={v.state === "running"} />}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 px-4 py-2 text-[13px]">
      <dt className="shrink-0 text-ink-faint">{label}</dt>
      <dd className="min-w-0 text-right text-ink">{children}</dd>
    </div>
  );
}

export default async function VideoPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const [{ id }, sp, jar] = await Promise.all([params, searchParams, cookies()]);
  const v = await video(id);
  if (!v) notFound();
  const admin = isAdmin(jar.get(ADMIN_COOKIE)?.value);
  const tab: Tab = TABS.includes(sp.tab as Tab) ? (sp.tab as Tab) : "transcript";
  const sid = v.state === "done" ? v.sessionId : null;
  const [segments, speakers, times] = sid ? await Promise.all([videoSegments(pool, sid), speakersFor([sid]), videoClaimTimes(pool, sid)]) : [[], [], new Map<string, number>()];
  const claims = (await claimsByIds([...times.keys()])).sort((a, b) => (times.get(a.id) ?? 0) - (times.get(b.id) ?? 0));

  // Who each label stands for now: merges are followed, so two labels of one voice share a key and read as one turn.
  const roster = new Map(speakers.map((s) => [speakerKey(s.sessionId, s.label), s]));
  const shown = (label: string | null) => resolveSpeaker(sid ?? "", label, roster);
  const keyOf = (label: string | null) => {
    if (label === null) return null;
    const who = shown(label);
    return who.promo ? "promo" : (who.proof?.label ?? who.name);
  };
  const byKey = new Map<string, ReturnType<typeof shown>>();
  for (const s of segments) if (s.speaker !== null) byKey.set(keyOf(s.speaker)!, shown(s.speaker));
  const talk = talkBySpeaker(segments, keyOf).filter((t) => t.speaker !== null);
  const index = new Map(talk.map((t, i) => [t.speaker, i]));
  const people: VideoPerson[] = talk.map((t) => {
    const who = byKey.get(t.speaker!)!;
    const proof = who.proof;
    return {
      name: who.name, avatar: who.avatar, image: who.image, role: who.role, promo: who.promo, named: proof !== null,
      href: who.entityId ? entityHref({ id: who.entityId, type: idType(who.entityId) }) : null,
      talkS: t.talkS, share: t.share, firstAt: t.firstAt,
      method: proof ? (proof.method ? METHOD_LABEL[proof.method] : "Name") : null,
      proof: proof ? proofLine(proof) : null, evidence: proof?.evidence ?? null, caption: proof?.caption ?? null, flags: proof ? nameFlags(proof) : [],
    };
  });
  const turns: VideoTurn[] = readableTurns(segments, keyOf).map((t) => ({ who: t.speaker === null ? null : (index.get(t.speaker) ?? null), start: t.start, paragraphs: t.paragraphs }));
  const waiting = v.state === "queued" || v.state === "running";
  const tabHref = (t: Tab) => (t === "transcript" ? `/videos/${v.videoId}` : `/videos/${v.videoId}?tab=${t}`);
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: "transcript", label: "Transcript" },
    { id: "claims", label: "Claims", count: claims.length },
    { id: "about", label: "About" },
  ];

  return (
    <article className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_19rem]" data-video-page={v.videoId} data-state={v.state}>
      <div className="min-w-0">
        <Link href="/videos" className="inline-flex min-h-9 items-center text-[13px] text-ink-faint transition-colors hover:text-ink">
          ← All videos
        </Link>
        {/* Pinned on wide screens so the transcript scrolls under the picture it belongs to. */}
        <div data-player-dock className="mt-1 bg-canvas lg:sticky lg:top-[var(--header-height)] lg:z-[5] lg:pt-2 lg:pb-3">
          <div className="lg:max-w-[calc(42vh*16/9)]">
            <div className="aspect-video w-full overflow-hidden rounded-xl border border-line bg-ink">
              <iframe
                id={PLAYER_FRAME_ID}
                src={embedUrl(v.videoId)}
                title={v.title ?? "YouTube video"}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                allowFullScreen
                className="size-full border-0"
              />
            </div>
          </div>
        </div>

        <header className="mt-3">
          <h1 className="text-[24px] leading-tight font-light tracking-tight text-ink">{v.title ?? watchUrl(v.videoId)}</h1>
          <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-faint">
            {v.channel && <span className="text-ink-soft">{v.channel}</span>}
            {v.channel && <span aria-hidden>·</span>}
            {v.publishedAt && <time dateTime={v.publishedAt}>{day(v.publishedAt)}</time>}
            {v.publishedAt && <span aria-hidden>·</span>}
            {v.durationS !== null && <span className="font-mono tabular-nums">{formatClock(v.durationS)}</span>}
            {v.durationS !== null && <span aria-hidden>·</span>}
            <a href={watchUrl(v.videoId)} target="_blank" rel="noreferrer" className="underline hover:text-ink">
              Watch on YouTube
            </a>
          </p>
        </header>

        <nav className="mt-5 flex gap-1 border-b border-line" aria-label="Video sections">
          {tabs.map((t) => (
            <Link key={t.id} href={tabHref(t.id)} scroll={false} aria-current={tab === t.id ? "page" : undefined} className={`-mb-px border-b-2 px-3 py-2 text-[13px] font-medium ${tab === t.id ? "border-accent text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}>
              {t.label}
              {t.count !== undefined && <span className="ml-1 tabular-nums text-ink-faint">{t.count}</span>}
            </Link>
          ))}
        </nav>

        <div className="mt-5">
          {tab === "transcript" &&
            (v.state !== "done" ? (
              <Waiting v={v} admin={admin} />
            ) : turns.length === 0 ? (
              <p className="rounded-xl border border-line bg-bg p-5 text-[14px] text-ink-soft">The transcript is empty: nothing was said in this recording.</p>
            ) : (
              <>
                <p className="mb-4 text-[12px] text-ink-faint">
                  {v.by === "captions"
                    ? "Read from YouTube's captions before videos ran on the GPU box, so speakers are not told apart."
                    : `${people.filter((p) => !p.promo).length} ${people.filter((p) => !p.promo).length === 1 ? "speaker" : "speakers"}, ${turns.length} turns, transcribed on the GPU box.`}{" "}
                  Click a time to play from there.
                </p>
                <VideoTranscript turns={turns} people={people} />
              </>
            ))}
          {tab === "claims" &&
            (claims.length === 0 ? (
              <p className="rounded-xl border border-line bg-bg p-5 text-[14px] text-ink-soft">
                {v.state === "done" ? "No claims have been filed from this video. Claim extraction runs after the transcript arrives, so a new video may not have been read yet." : "Claims are filed once the video has a transcript."}
              </p>
            ) : (
              <ol className="space-y-4" data-video-claims>
                {claims.map((c) => (
                  <li key={c.id}>
                    <div className="mb-1.5 flex items-center gap-2 text-[12px]">
                      <SeekButton at={times.get(c.id) ?? 0} className="rounded-full border border-line px-2 py-0.5 text-[12px]">
                        ▶ {formatClock(times.get(c.id) ?? 0)}
                      </SeekButton>
                    </div>
                    <ClaimCard claim={c} />
                  </li>
                ))}
              </ol>
            ))}
          {tab === "about" &&
            (v.description ? (
              <p className="max-w-[80ch] text-[14px] leading-relaxed break-words whitespace-pre-wrap text-ink-soft">{v.description}</p>
            ) : (
              <p className="rounded-xl border border-line bg-bg p-5 text-[14px] text-ink-soft">Fiber holds no description for this video.</p>
            ))}
        </div>
      </div>

      <aside className="space-y-5 lg:sticky lg:top-24 lg:max-h-[calc(100dvh-7.5rem)] lg:self-start lg:overflow-y-auto">
        <section className="rounded-xl border border-line bg-bg" data-video-run>
          <h2 className="border-b border-line px-4 py-2.5 text-[12px] font-semibold tracking-wider text-ink-faint uppercase">Run</h2>
          <dl className="divide-y divide-line">
            <Fact label="Status">
              <span className={`font-semibold ${TONE[v.state]}`}>{STATE_LABEL[v.state]}</span>
            </Fact>
            {v.state === "done" && <Fact label="Transcribed by">{v.by === "box" ? "The GPU box" : "YouTube captions"}</Fact>}
            {v.by === "box" && <Fact label="Picture analysed">{v.images ? "Yes" : "No"}</Fact>}
            {v.requestedAt && (
              <Fact label="Added">
                <time dateTime={v.requestedAt} title={new Date(v.requestedAt).toUTCString()} suppressHydrationWarning>
                  {formatAgo(v.requestedAt, Date.now())}
                </time>
              </Fact>
            )}
            {v.state === "done" && <Fact label="Claims">{claims.length}</Fact>}
          </dl>
          {tab !== "transcript" && v.state !== "done" && <p className="border-t border-line px-4 py-2.5 text-[13px] text-ink-soft">{waitingLine(v)}.</p>}
          {admin && v.state === "done" && v.by === "box" && (
            <div className="border-t border-line px-4 py-3">
              <VideoQueue videoId={v.videoId} label="Run again" rerun images={v.images} />
            </div>
          )}
        </section>

        {people.length > 0 && (
          <section className="rounded-xl border border-line bg-bg">
            <h2 className="border-b border-line px-4 py-2.5 text-[12px] font-semibold tracking-wider text-ink-faint uppercase">Speakers</h2>
            <VideoSpeakers people={people} />
          </section>
        )}
      </aside>
      {waiting && <VideoRunsRefresh />}
    </article>
  );
}
