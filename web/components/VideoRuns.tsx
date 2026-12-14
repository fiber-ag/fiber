import Link from "next/link";
import { cookies } from "next/headers";
import { ADMIN_COOKIE, isAdmin } from "@/lib/admin";
import type { BoxHealth } from "@/lib/box";
import { pool } from "@/lib/db";
import { formatAgo } from "@/lib/format";
import { listRuns, MAX_ATTEMPTS, type RunState, type VideoRun } from "@/lib/video-runs";
import { VideoAddForm, VideoCancel, VideoRemove, VideoRetry, VideoRunsRefresh } from "./VideoRunControls";

const LABEL: Record<RunState, string> = { queued: "Queued", running: "Running", done: "Done", failed: "Failed", cancelled: "Cancelled" };
const TONE: Record<RunState, string> = { queued: "text-ink-soft", running: "text-ink", done: "text-bull", failed: "text-bear", cancelled: "text-ink-faint" };

/** h:mm:ss past an hour, else m:ss. */
function clock(s: number): string {
  const whole = Math.max(0, Math.floor(s));
  const [h, m, sec] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), whole % 60];
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

/** What the run is doing now, in the words of someone waiting for it. */
function detail(r: VideoRun, place: number): string | null {
  if (r.state === "running") {
    if (!r.progress) return "Starting";
    const { readS, durationS } = r.progress;
    if (durationS === null || durationS <= 0) return `Transcribed ${clock(readS)}`;
    // The transcript is in; the one pass that tells the speakers apart runs over the whole recording at the end.
    if (readS >= durationS - 5) return "Separating speakers";
    return `Transcribed ${clock(readS)} of ${clock(durationS)}`;
  }
  if (r.state === "queued") {
    const where = place === 1 ? "Next in line" : `${place} in line`;
    return r.attempts > 0 ? `${where}, try ${r.attempts + 1} of ${MAX_ATTEMPTS}` : where;
  }
  return null;
}

/** YouTube links queued for the GPU box. Anyone sees the queue; only an admin adds, cancels or tries a failed run again (`fiber videos add|cancel` does the same). */
export async function VideoRuns({ box }: { box: BoxHealth }) {
  const [runs, jar] = await Promise.all([listRuns(pool), cookies()]);
  const admin = isAdmin(jar.get(ADMIN_COOKIE)?.value);
  const open = runs.filter((r) => r.state === "running" || r.state === "queued");
  const running = open.filter((r) => r.state === "running").length;
  const blockedUntil = box.ok ? box.videosBlockedUntil : null;
  let place = 0;

  return (
    <section className="space-y-3" data-video-runs>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-[13px] font-semibold tracking-wider text-ink-faint uppercase">Video runs</h2>
        <span className="text-[13px] text-ink-faint">
          {running} running, {open.length - running} queued ·{" "}
          <Link href="/videos" className="text-accent hover:underline">
            All videos
          </Link>
        </span>
        <p className="w-full text-[13px] text-ink-faint">
          A recorded YouTube video, transcribed with its speakers told apart and named. Runs take the slots live streams leave free, oldest request first.
        </p>
      </div>
      <div className="rounded-xl border border-line bg-bg">
        {admin && <VideoAddForm />}
        {blockedUntil && (
          <p className="border-b border-line px-4 py-3 text-[13px] text-warn" data-videos-blocked>
            YouTube is refusing downloads from the GPU box, so queued runs are held. It tries again{" "}
            <time dateTime={blockedUntil} suppressHydrationWarning>
              at {new Date(blockedUntil).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })}
            </time>
            .
          </p>
        )}
        {runs.length === 0 ? (
          <p className="p-4 text-[14px] text-ink-soft">
            No video runs yet. {admin ? "Paste a YouTube link above to transcribe a recording." : "An admin can add a YouTube link here to transcribe a recording."}
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {runs.map((r) => {
              if (r.state === "queued") place++;
              const now = detail(r, place);
              const share = r.state === "running" && r.progress?.durationS ? Math.min(1, r.progress.readS / r.progress.durationS) : null;
              return (
                <li key={r.videoId} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3" data-video-run={r.videoId} data-state={r.state}>
                  <div className="min-w-0 flex-1 basis-64">
                    <Link href={`/videos/${r.videoId}`} title={r.title ?? r.url} className="block truncate text-[14px] font-medium text-ink hover:text-accent hover:underline">
                      {r.title ?? r.url}
                    </Link>
                    <div className="truncate text-[12px] text-ink-faint">
                      {r.channel ? `${r.channel} · ` : ""}
                      {r.requestedAt ? (
                        <time dateTime={r.requestedAt} title={new Date(r.requestedAt).toUTCString()} suppressHydrationWarning>
                          added {formatAgo(r.requestedAt, Date.now())}
                        </time>
                      ) : (
                        "added"
                      )}
                      {r.images ? " · picture analysed" : ""}
                    </div>
                    {r.error && r.state !== "done" && r.state !== "cancelled" && (
                      <div className={`truncate text-[12px] ${r.state === "failed" ? "text-bear" : "text-ink-soft"}`} title={r.error}>
                        {r.state === "failed" ? "" : "Last try: "}
                        {r.error}
                      </div>
                    )}
                  </div>
                  <div className="text-right text-[13px]">
                    <div className={`font-semibold ${TONE[r.state]}`}>{LABEL[r.state]}</div>
                    {now && <div className="tabular-nums text-ink-soft">{now}</div>}
                    {share !== null && (
                      <div className="mt-1 ml-auto h-1 w-28 overflow-hidden rounded-full bg-line" role="progressbar" aria-label="Transcribed" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
                        <div className="h-full bg-live" style={{ width: `${share * 100}%` }} />
                      </div>
                    )}
                  </div>
                  {admin && (r.state === "queued" || r.state === "running") && <VideoCancel videoId={r.videoId} running={r.state === "running"} />}
                  {admin && (r.state === "failed" || r.state === "cancelled") && (
                    <span className="inline-flex items-center gap-3">
                      <VideoRetry videoId={r.videoId} images={r.images} />
                      <VideoRemove videoId={r.videoId} />
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {open.length > 0 && <VideoRunsRefresh />}
    </section>
  );
}
