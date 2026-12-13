import Link from "next/link";
import { StatusBadge } from "@/components/StatusBadge";
import { SpeechSources } from "@/components/SpeechSources";
import { VideoRuns } from "@/components/VideoRuns";
import { formatAgo } from "@/lib/format";
import { SOURCE_GROUP_LABEL } from "@/lib/sources";
import { boxHealth } from "@/lib/box";
import { pool } from "@/lib/db";
import { llmCost, sourceStatus, streamSessions, type SessionRow, type SourceStatus } from "@/lib/status";

export const dynamic = "force-dynamic";

const n = (x: number) => x.toLocaleString("en-US");
const usd = (x: number, digits = 3) => `$${x.toFixed(digits)}`;

const TABS = [
  { id: "speech", label: "Speech" },
  { id: "sources", label: "Sources" },
  { id: "sessions", label: "Sessions" },
  { id: "llm", label: "LLM cost" },
] as const;
type Tab = (typeof TABS)[number]["id"];

/** Status-page groups, in display order: YouTube channels are RSS feeds but read as their own kind of source. */
const GROUPS = ["News", "Macro & regulators", "YouTube channels", "Live streams", "Treasury"] as const;
function groupOf(s: SourceStatus): (typeof GROUPS)[number] {
  if (s.youtube) return "YouTube channels";
  if (s.group === "live") return "Live streams";
  return SOURCE_GROUP_LABEL[s.group] as (typeof GROUPS)[number];
}

const UPLOADS_SHOWN = 25;

function Ago({ iso }: { iso: string | null }) {
  if (!iso) return <span className="text-ink-faint">never</span>;
  return (
    <time dateTime={iso} title={new Date(iso).toUTCString()} suppressHydrationWarning>
      {formatAgo(iso, Date.now())}
    </time>
  );
}

function Section({ title, children, note, aside }: { title: string; children: React.ReactNode; note?: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-[13px] font-semibold tracking-wider text-ink-faint uppercase">{title}</h2>
        {aside && <span className="text-[13px] text-ink-faint">{aside}</span>}
        {note && <p className="w-full text-[13px] text-ink-faint">{note}</p>}
      </div>
      <div className="overflow-x-auto rounded-xl border border-line bg-bg">{children}</div>
    </section>
  );
}

function Tile({ href, label, value, detail, tone }: { href: string; label: string; value: React.ReactNode; detail: React.ReactNode; tone?: "bull" | "bear" }) {
  return (
    <Link href={href} scroll={false} className="block rounded-xl border border-line bg-bg p-4 transition-colors hover:border-ink-faint">
      <div className="text-[12px] font-semibold tracking-wider text-ink-faint uppercase">{label}</div>
      <div className={`mt-1 text-[22px] leading-tight font-light ${tone === "bull" ? "text-bull" : tone === "bear" ? "text-bear" : "text-ink"}`}>{value}</div>
      <div className="mt-1 truncate text-[13px] text-ink-soft">{detail}</div>
    </Link>
  );
}

const th = "px-3 py-2 text-left text-[12px] font-semibold whitespace-nowrap text-ink-faint";
const td = "px-3 py-2 whitespace-nowrap";
const num = `${td} text-right tabular-nums`;

function SessionTable({ sessions, uploads }: { sessions: SessionRow[]; uploads?: boolean }) {
  return (
    <table className="w-full text-[14px]">
      <thead className="border-b border-line">
        <tr>
          <th className={th}>{uploads ? "Video" : "Source"}</th>
          <th className={th}>State</th>
          <th className={th}>{uploads ? "Published" : "Started"}</th>
          <th className={th}>Last segment</th>
          {!uploads && <th className={th}>Video</th>}
        </tr>
      </thead>
      <tbody className="divide-y divide-line">
        {sessions.map((s) => {
          const href = `https://www.youtube.com/watch?v=${s.videoId}`;
          return (
            <tr key={s.id}>
              {uploads ? (
                <td className="max-w-0 px-3 py-2 sm:w-1/2">
                  <a href={href} target="_blank" rel="noreferrer" title={s.title ?? s.videoId} className="block truncate font-medium text-ink hover:text-accent hover:underline">
                    {s.title ?? s.videoId}
                  </a>
                  <div className="truncate text-[12px] text-ink-faint">{s.source}</div>
                </td>
              ) : (
                <td className={`${td} font-medium`}>{s.source}</td>
              )}
              <td className={td}>
                <StatusBadge session={s} />
              </td>
              <td className={td}>
                <Ago iso={s.startedAt} />
              </td>
              <td className={td}>
                <Ago iso={s.lastSegmentAt} />
              </td>
              {!uploads && (
                <td className={td}>
                  <a href={href} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                    {s.title ?? s.videoId}
                  </a>
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function SourceTable({ sources }: { sources: SourceStatus[] }) {
  return (
    <table className="w-full text-[14px]">
      <thead className="border-b border-line">
        <tr>
          <th className={th}>Source</th>
          <th className={th}>Last poll</th>
          <th className={th}>Last new item</th>
          <th className={`${th} text-right`}>Items 24 h</th>
          <th className={`${th} text-right`}>Triaged in</th>
          <th className={th}>Extract</th>
          <th className={`${th} text-right`}>Pending</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-line">
        {sources.map((s) => (
          <tr key={s.id} data-source={s.id}>
            <td className={`${td} font-medium`}>
              {s.name}
              <span className="ml-1.5 text-[12px] font-normal text-ink-faint">{s.id}</span>
            </td>
            <td className={td} title={s.pollError ?? undefined}>
              {s.kind === "stream" ? <span className="text-ink-faint">watched</span> : <Ago iso={s.polledAt} />}
              {s.pollError && <span className="ml-1.5 text-bear">failed</span>}
            </td>
            <td className={td}>
              <Ago iso={s.lastItemAt} />
            </td>
            <td className={num}>{n(s.items24h)}</td>
            <td className={num}>{n(s.in24h)}</td>
            <td className={`${td} text-ink-soft`}>{s.kind === "treasury" ? "none" : s.policy}</td>
            <td className={`${num} ${s.pending ? "font-semibold" : "text-ink-faint"}`}>{n(s.pending)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default async function StatusPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const asked = (await searchParams).tab;
  const tab: Tab = TABS.find((t) => t.id === asked)?.id ?? "speech";
  const [sources, sessions, box, cost] = await Promise.all([sourceStatus(), streamSessions(), boxHealth(pool), llmCost(24)]);
  const slots = box.ok ? `${box.slotsUsed ?? "?"} of ${box.maxSlots ?? "?"} slots` : "";
  const extractCalls = cost.rows.filter((r) => r.step === "extract").reduce((a, r) => a + r.calls, 0);

  const failed = sources.filter((s) => s.pollError);
  const pending = sources.reduce((a, s) => a + s.pending, 0);
  const live = sessions.filter((s) => s.kind === "live");
  const uploads = sessions.filter((s) => s.kind === "video");
  const onAir = live.filter((s) => s.state === "live");
  const stalled = live.filter((s) => s.state === "reconnecting").length;
  const grouped = GROUPS.map((g) => ({ group: g, rows: sources.filter((s) => groupOf(s) === g) })).filter((g) => g.rows.length);

  return (
    <div className="space-y-8" data-status-page>
      <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">Status</h1>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile
          href="?tab=speech"
          label="GPU box"
          tone={box.ok ? "bull" : "bear"}
          value={box.ok ? "Online" : "Offline"}
          detail={box.ok ? `${slots} in use, ${n(box.outboxDepth ?? 0)} turns to send` : box.error}
        />
        <Tile
          href="?tab=sources"
          label="Sources"
          tone={failed.length ? "bear" : undefined}
          value={failed.length ? `${failed.length} failing` : `${sources.length} ok`}
          detail={`${n(pending)} items waiting for extraction`}
        />
        <Tile
          href="?tab=sessions"
          label="On air"
          value={onAir.length}
          detail={stalled ? `${stalled} reconnecting, ${uploads.length} uploads in 24 h` : `${uploads.length} uploads transcribed in 24 h`}
        />
        <Tile href="?tab=llm" label="LLM, 24 h" value={usd(cost.total, 2)} detail={`${n(cost.calls)} calls, ${n(cost.ok)} ok signals`} />
      </div>

      <nav aria-label="Status sections" className="flex gap-1 overflow-x-auto border-b border-line">
        {TABS.map((t) => (
          <Link
            key={t.id}
            href={`?tab=${t.id}`}
            scroll={false}
            aria-current={t.id === tab ? "page" : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-[14px] whitespace-nowrap transition-colors ${
              t.id === tab ? "border-accent font-semibold text-ink" : "border-transparent text-ink-soft hover:text-ink"
            }`}
          >
            {t.label}
          </Link>
        ))}
      </nav>

      {tab === "speech" && (
        <>
          <Section title="GPU box">
            <p className="p-4 text-[14px]" data-speech={box.ok ? "up" : "down"}>
              {box.ok ? (
                <>
                  <span className="font-semibold text-bull">Online</span>: {box.boxId}, {slots} in use, {n(box.outboxDepth ?? 0)} turns waiting to send
                  {box.version ? <>, version <code>{box.version.slice(0, 7)}</code></> : null}. Last heard {box.ageS} s ago.
                </>
              ) : (
                <>
                  <span className="font-semibold text-bear">Offline</span>: {box.error}. It pushes to <code>/api/box/ingest</code> every 15 s while it runs.
                </>
              )}
            </p>
          </Section>
          <SpeechSources />
          <VideoRuns box={box} />
        </>
      )}

      {tab === "sources" &&
        grouped.map(({ group, rows }) => {
          const bad = rows.filter((s) => s.pollError).length;
          const waiting = rows.reduce((a, s) => a + s.pending, 0);
          return (
            <Section
              key={group}
              title={group}
              aside={
                <>
                  {rows.length} sources{bad ? <span className="text-bear">, {bad} failing</span> : null}
                  {waiting ? `, ${n(waiting)} pending` : null}
                </>
              }
            >
              <SourceTable sources={rows} />
            </Section>
          );
        })}
      {tab === "sources" && (
        <p className="text-[13px] text-ink-faint">
          Pending: triaged in, not a repeat story, not screened out by the gate, and not yet extracted (an item stops after 3 failed tries).
        </p>
      )}

      {tab === "sessions" && (
        <>
          <Section title="Live streams" note="Live while the transcript keeps arriving: a session marked live with no segment for 3 minutes shows Reconnecting.">
            {live.length === 0 ? <p className="p-4 text-[14px] text-ink-soft">No live sessions in the last 24 h.</p> : <SessionTable sessions={live} />}
          </Section>
          <Section title="Uploads" aside={uploads.length > UPLOADS_SHOWN ? `latest ${UPLOADS_SHOWN} of ${n(uploads.length)}` : undefined}>
            {uploads.length === 0 ? <p className="p-4 text-[14px] text-ink-soft">No uploads transcribed in the last 24 h.</p> : <SessionTable sessions={uploads.slice(0, UPLOADS_SHOWN)} uploads />}
          </Section>
        </>
      )}

      {tab === "llm" && (
        <Section
          title="LLM, last 24 h"
          note={
            <>
              {n(cost.triagedIn)} items triaged in, {n(cost.repeats)} repeat stories skipped, gate {n(cost.gateYes)} yes / {n(cost.gateNo)} no.{" "}
              {n(cost.ok)} ok signals ({n(cost.major)} major), {cost.ok ? usd(cost.total / cost.ok, 4) : "-"} per ok signal. Same numbers as{" "}
              <code>fiber cost --hours 24</code>.
            </>
          }
        >
          <table className="w-full text-[14px]" data-llm-calls={cost.calls} data-extract-calls={extractCalls}>
            <thead className="border-b border-line">
              <tr>
                <th className={th}>Step</th>
                <th className={th}>Model</th>
                <th className={`${th} text-right`}>Calls</th>
                <th className={`${th} text-right`}>Errors</th>
                <th className={`${th} text-right`}>Cost</th>
                <th className={`${th} text-right`}>Fresh in</th>
                <th className={`${th} text-right`}>Cache write</th>
                <th className={`${th} text-right`}>Cache read</th>
                <th className={`${th} text-right`}>Output</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {cost.rows.map((r) => (
                <tr key={`${r.step}-${r.model}`}>
                  <td className={`${td} font-medium`}>{r.step}</td>
                  <td className={td}>{r.model}</td>
                  <td className={num}>{n(r.calls)}</td>
                  <td className={`${num} ${r.errors ? "text-bear" : ""}`}>{n(r.errors)}</td>
                  <td className={num}>{usd(r.cost)}</td>
                  <td className={num}>{n(r.fresh)}</td>
                  <td className={num}>{n(r.cacheWrite)}</td>
                  <td className={num}>{n(r.cacheRead)}</td>
                  <td className={num}>{n(r.output)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="border-t border-line font-semibold">
              <tr>
                <td className={td}>Total</td>
                <td className={td} />
                <td className={num}>{n(cost.calls)}</td>
                <td className={td} />
                <td className={num}>{usd(cost.total)}</td>
                <td className={td} colSpan={4} />
              </tr>
            </tfoot>
          </table>
        </Section>
      )}
    </div>
  );
}
