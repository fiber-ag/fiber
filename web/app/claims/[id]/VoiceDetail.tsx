import Link from "next/link";
import { CoinGeckoCredit } from "@/components/CoinGeckoCredit";
import { PostTime } from "@/components/PostTime";
import { Avatar } from "@/components/Avatar";
import { SaveButton } from "@/components/Prefs";
import type { ClaimView } from "@/lib/claims";
import { entityHref, formatClock, idType, sourceName, withStart } from "@/lib/format";
import { forecastLabel } from "@/lib/story-tabs";
import { MoveChart } from "@/components/MoveChart";
import { claimSeries } from "@/lib/move-series";
import { pool } from "@/lib/db";
import { PlatformLogo } from "@/components/PlatformLogo";
import { sourcePlatform, voiceDetail } from "@/lib/voices";

const date = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function Passage({ evidence: e, featured = false }: { evidence: ClaimView["evidence"][number]; featured?: boolean }) {
  const { episode } = e;
  const moment = episode.kind === "stream" ? e.t0 : null;
  const url = moment !== null ? withStart(episode.url, moment) : episode.url;
  const platform = sourcePlatform(episode.source_id, episode.url);
  const outlet = sourceName(episode.source_id, episode.url);
  return (
    <div className="py-4 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="inline-flex items-center gap-1.5 font-semibold">
          {platform && <PlatformLogo platform={platform} />}
          <span className={platform === "x" ? "sr-only" : undefined}>{outlet}</span>
        </span>
        <span className="text-xs text-ink-soft">{date.format(new Date(e.said_at))} UTC</span>
        {episode.source_id === "coingecko-news" && <CoinGeckoCredit />}
        {(e.re_report_of || e.attribution === "reported") && <span className="text-xs text-ink-soft">· Relayed report</span>}
      </div>
      {episode.title && <p className="mt-1 leading-relaxed text-ink-soft">{episode.title}</p>}
      {!featured && e.quote.trim() && (
        <blockquote className="mt-3 border-l-2 border-line pl-3 leading-relaxed">
          {e.speaker_name && <span className="block text-xs text-ink-soft">{e.speaker_name}</span>}
          “{e.quote.trim()}”
        </blockquote>
      )}
      {/^https?:\/\//i.test(url) && (
        <a href={url} target="_blank" rel="noreferrer" className="mt-2 inline-block font-medium text-accent hover:underline">
          {moment !== null ? `Watch at ${formatClock(moment)}` : episode.kind === "stream" ? "Open recording" : episode.kind === "x" ? "View post" : "Read article"} ↗
        </a>
      )}
    </div>
  );
}

export function VoiceDetail({ claim: c }: { claim: ClaimView }) {
  const { quote, lead, additional } = voiceDetail(c);
  const at = quote && lead ? lead.said_at : c.first_said_at;
  const topics = c.entities.filter(e => !c.speakers.some(s => s.entity_id === e.id));
  const prediction = c.prediction as { resolves_if?: string; time_estimated?: boolean } | null;
  return (
    <article data-claim={c.id} className="wrap-anywhere">
      <header className="flex items-start justify-between gap-3">
        <div className="space-y-3">
          {c.speakers.map((s, index) => {
            const id = s.entity_id;
            const content = (
              <div className="flex items-center gap-3">
                <Avatar name={s.name} image={s.image} className="size-12 text-sm sm:size-14" />
                <div>
                  <p className="text-lg font-semibold tracking-tight group-hover:underline">{s.name}</p>
                  {s.headline && <p className="text-sm text-ink-soft">{s.headline}</p>}
                </div>
              </div>
            );
            return id ? <Link key={id} className="group block" href={entityHref({ id, type: idType(id) })}>{content}</Link> : <div key={index}>{content}</div>;
          })}
          {!c.speakers.length && <p className="font-semibold">{lead ? sourceName(lead.episode.source_id, lead.episode.url) : "Reported statement"}</p>}
        </div>
        <SaveButton id={c.id} />
      </header>
      <p className="mt-6 text-[13px] text-ink-soft">
        {quote ? "Direct quote" : "Summary"} · <PostTime at={at} />
      </p>
      <h1 className="mt-2 font-[Georgia,serif] text-[24px] leading-[1.35] tracking-[-0.02em] sm:text-[29px]">
        {quote ? <>“{quote}”</> : c.statement}
      </h1>
      {c.condition && <p className="mt-3 text-sm text-ink-soft">Condition · {c.condition}</p>}
      <div className="mt-5 flex flex-wrap items-center gap-2 text-[13px] font-medium">
        {topics.map(e => {
          const stance = e.id === c.stance?.entity_id ? c.stance.value : null;
          return (
            <Link href={`/topics/${encodeURIComponent(e.id)}`} key={e.id}
              className={`rounded-md px-2.5 py-1 hover:underline ${stance === "bullish" ? "bg-emerald-50 text-emerald-800" : stance === "bearish" ? "bg-red-50 text-red-800" : "bg-surface"}`}>
              {stance && <span>{stance[0].toUpperCase() + stance.slice(1)} on </span>}{e.name}
            </Link>
          );
        })}
      </div>
      {c.kind === "prediction" && (
        <div className="mt-5 space-y-1 rounded-xl bg-surface p-4 text-sm">
          <p className="font-semibold">{forecastLabel(c)}</p>
          {c.target_time && <p>{prediction?.time_estimated ? `Due about ${c.target_time} · estimated, the speaker gave no exact date` : `Due ${c.target_time}`}</p>}
          {prediction?.resolves_if && <p>What would settle it · {prediction.resolves_if}</p>}
          {c.verdict_reason && <p>{c.verdict_reason}</p>}
          <Link href="/predictions" className="text-accent">How forecasts are checked →</Link>
        </div>
      )}
      {c.events.map(e => <p key={e.id} className="mt-3 text-sm text-ink-soft">{e.name} · {e.occurs_on}</p>)}
      <section id="evidence" className="mt-7 scroll-mt-36 border-t border-line pt-5">
        <h2 className="text-base font-semibold">{quote ? "Source of the quote" : "Source material"}</h2>
        {lead ? <Passage evidence={lead} featured={!!quote} /> : <p className="mt-2 text-sm text-ink-soft">No source passage is available.</p>}
        {!!additional.length && (
          <details className="rounded-lg bg-surface px-4">
            <summary className="cursor-pointer py-3 text-sm font-medium">Additional coverage ({additional.length})</summary>
            <div className="divide-y divide-line border-t border-line">
              {additional.map(e => <Passage key={e.span_id} evidence={e} />)}
            </div>
          </details>
        )}
      </section>
    </article>
  );
}

const percent = new Intl.NumberFormat("en", { maximumFractionDigits: 2, signDisplay: "exceptZero" });

export async function MarketContext({ claim }: { claim: ClaimView }) {
  if (!claim.moves.length) return null;
  const ids = claim.moves.flatMap(m => m.entity_id ?? []);
  const [{ rows }, series] = await Promise.all([
    pool.query<{ id: string; name: string; image: string | null }>(
      "select e.id, e.name, i.image_url as image from entities e left join entity_images i on i.entity_id=e.id where e.id = any($1::text[])", [ids]),
    claimSeries(pool, claim.id),
  ]);
  const assets = new Map(rows.map(r => [r.id, r]));
  const windows = [...new Set(claim.moves.map(m => m.window))];
  return (
    <section className="rounded-[16px] border border-line bg-white p-5">
      <h2 className="text-lg font-semibold tracking-tight">After the statement</h2>
      {windows.map((window, index) => {
        const charts = (
          <ul className="divide-y divide-line">
            {claim.moves.filter(m => m.window === window).map(m => {
              const asset = assets.get(m.entity_id ?? "");
              const prices = series.get(`${m.target}/${window}`);
              return (
                <li key={m.target} className="py-4 text-sm">
                  <div className="flex items-center gap-2 font-semibold">
                    {asset ? (
                      <Link className="flex min-w-0 items-center gap-2 hover:underline" href={`/topics/${encodeURIComponent(asset.id)}`}>
                        <Avatar {...asset} person={false} className="size-6 text-xs" />
                        <span className="truncate">{asset.name}</span>
                      </Link>
                    ) : <span className="capitalize">{m.target.split(":").pop()?.replaceAll("-", " ")}{m.target.startsWith("cat:") && " market cap"}</span>}
                    <span className={`ml-auto tabular-nums ${m.pct_move > 0 ? "text-bull" : m.pct_move < 0 ? "text-bear" : ""}`}>{percent.format(m.pct_move)}%</span>
                  </div>
                  {prices && <MoveChart series={prices} name={asset?.name ?? m.target} pct={m.pct_move} />}
                  <p className="mt-2 text-xs text-ink-soft">Benchmark · <span className="capitalize">{m.benchmark}</span> {percent.format(m.benchmark_pct)}%{m.via && ` · via ${m.via}`}</p>
                </li>
              );
            })}
          </ul>
        );
        return windows.length === 1 ? (
          <div key={window}><p className="mt-1 text-xs text-ink-soft">First {window} · USD</p>{charts}</div>
        ) : (
          <details key={window} name="price-window" open={index === 0} className="mt-3 border-t border-line pt-3">
            <summary className="cursor-pointer text-sm font-medium">First {window} · USD</summary>{charts}
          </details>
        );
      })}
      <CoinGeckoCredit />
    </section>
  );
}
