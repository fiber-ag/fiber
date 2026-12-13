import Link from "next/link";
import { Avatar } from "./Avatar";
import { EntityChip } from "./EntityChip";
import { SaveButton } from "./Prefs";
import { forecastLabel } from "@/lib/story-tabs";
import { MoveStrip } from "./MoveStrip";
import type { ClaimView } from "@/lib/claims";
import { entityHref, formatAgo, idType, sourceName, withoutSpeaker, formatClock, withStart } from "@/lib/format";
import type { SignalMove } from "@/lib/signal-moves";

const ago = (iso: string) => formatAgo(iso, Date.now()).replace(" ago", "");
const BENCHMARK: Record<string, string> = { bitcoin: "BTC", ethereum: "ETH", solana: "SOL" };
const STANCE: Record<NonNullable<ClaimView["stance"]>["value"], { label: string; text: string; box: string }> = {
  bullish: { label: "▲ Bullish", text: "text-bull", box: "bg-bull/10" },
  bearish: { label: "▼ Bearish", text: "text-bear", box: "bg-bear/10" },
  neutral: { label: "● Neutral", text: "text-ink-soft", box: "bg-sunk" },
};

function movesOf(c: ClaimView): SignalMove[] {
  const names = new Map(c.entities.map((e) => [e.id, e.name]));
  return c.moves.map((m) => ({
    target: m.target,
    label: (m.entity_id && names.get(m.entity_id)) || m.target.split(":")[1]?.replace(/-/g, " ") || m.target,
    window: m.window as SignalMove["window"],
    pctMove: m.pct_move,
    benchmarkLabel: BENCHMARK[m.benchmark] ?? m.benchmark,
    benchmarkPct: m.benchmark_pct,
    via: m.via,
  }));
}

function Chip({ e }: { e: ClaimView["entities"][number] }) {
  return <EntityChip id={e.id} name={e.name} image={e.image} person={e.type === "person"} href={entityHref({ id: e.id, type: idType(e.id) })} />;
}

function Passage({ e }: { e: ClaimView["evidence"][number] }) {
  const talk = e.episode.kind === "stream";
  const source = sourceName(e.episode.source_id, talk ? undefined : e.episode.url);
  const moment = talk ? e.t0 : null;
  const href = moment !== null ? withStart(e.episode.url, moment) : e.episode.url;
  return (
    <div className="space-y-2 border-l-2 border-accent pl-3">
      <p className="text-[13px] text-ink-soft">
        {source} · <time dateTime={e.said_at}>{new Date(e.said_at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })} UTC</time>
        {e.re_report_of && " · Relayed report"}
      </p>
      {e.quote.trim() && <blockquote className="text-base leading-relaxed">“{e.quote}”</blockquote>}
      <a href={href} target="_blank" rel="noreferrer" className="block text-sm font-medium text-accent hover:underline">
        {moment !== null ? `Play from ${formatClock(moment)}` : talk ? "Open recording" : "Read original"} ↗
      </a>
      {e.episode.title && <p className="text-[13px] text-ink-soft">{e.episode.title}</p>}
      {moment !== null && <a href={e.episode.url} target="_blank" rel="noreferrer" className="text-[13px] text-accent hover:underline">Full recording ↗</a>}
    </div>
  );
}

/**
 * One resolved claim from the agent pipeline. In the feed it is a compact post: who said it, the statement, the market
 * move and its lean. With `detail` it also carries every verbatim quote, the prediction, certainty, events and links.
 */
export function ClaimCard({ claim: c, detail = false }: { claim: ClaimView; detail?: boolean }) {
  const speaker = c.speakers[0] ?? null;
  const first = c.evidence[0];
  const subject = !speaker && !detail ? c.entities[0] : undefined;
  const image = speaker?.image ?? subject?.image ?? null;
  const name = speaker?.name ?? subject?.name ?? (first ? sourceName(first.episode.source_id, first.episode.url) : "Fiber");
  const headId = speaker?.entity_id ?? subject?.id ?? null;
  const href = headId ? entityHref({ id: headId, type: idType(headId) }) : null;
  const outlets = new Set(c.evidence.map((e) => sourceName(e.episode.source_id, e.episode.url)));
  const live = first?.episode.kind === "stream";
  const stanceEntity = c.stance ? c.entities.find((e) => e.id === c.stance!.entity_id && e.tradable) : undefined;
  const stance = c.stance && stanceEntity ? STANCE[c.stance.value] : null;
  // The speaker is never among what the claim is about; the stance's instrument has its own place in the footer.
  const contextEntities = c.entities.filter((e) => e.id !== speaker?.entity_id && e.id !== stanceEntity?.id).slice(0, detail ? 5 : 3);
  const prediction = c.prediction && typeof c.prediction === "object" ? (c.prediction as { resolves_if?: string | null }) : null;

  const statement = withoutSpeaker(c.statement, speaker?.name);

  return (
    <article className={detail ? "" : "relative py-5"} data-claim={c.id}>
      <header className="flex items-center gap-3">
        {href ? (
          <Link href={href} className="relative z-10 shrink-0">
            <Avatar name={name} image={image} person={!subject || subject.type === "person"} className="size-9 text-[13px]" />
          </Link>
        ) : (
          <Avatar name={name} image={null} className="size-9 text-[13px]" />
        )}
        <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-center gap-1.5 text-[14px] leading-5">
          {href ? (
            <Link href={href} className="relative z-10 truncate font-medium text-ink hover:underline">{name}</Link>
          ) : (
            <span className="truncate font-medium text-ink">{name}</span>
          )}
          {c.speakers.length > 1 && <span className="shrink-0 text-ink-faint">+{c.speakers.length - 1}</span>}
          {live && <span className="shrink-0 rounded-[3px] border border-bear/40 px-1 text-[10.5px] tracking-wide text-bear">{detail ? "Recording" : "LIVE"}</span>}
          <span className="shrink-0 text-ink-faint">·</span>
          <time className="shrink-0 text-ink-faint" dateTime={c.first_said_at} title={new Date(c.first_said_at).toUTCString()} suppressHydrationWarning>
            {ago(c.first_said_at)}
          </time>
        </p>
        {speaker?.headline && <p className="truncate text-[13px] leading-5 text-ink-soft" data-speaker-headline>{speaker.headline}</p>}
        </div>
        {detail && <SaveButton id={c.id} />}
      </header>

      {detail ? (
        <h1 className="mt-4 text-[22px] leading-[1.35] text-ink">{statement}</h1>
      ) : (
        <Link href={`/claims/${c.id}`} className="mt-2.5 block text-[16px] leading-[1.45] text-ink after:absolute after:inset-0">
          {statement}
        </Link>
      )}
      {c.condition && <p className="mt-1 text-[13px] text-ink-soft">{/^if\b/i.test(c.condition) ? c.condition : `If ${c.condition}`}</p>}

      {detail ? (
        <section className="mt-3 space-y-4">
          {c.evidence.length ? (
            <>
              <a href="#evidence" className="inline-block text-sm font-medium text-accent hover:underline">See evidence ↓</a>
              <h2 id="evidence" tabIndex={-1} className="scroll-mt-32 text-sm font-medium">Original sources</h2>
              {c.evidence.map(e => <Passage key={e.span_id} e={e} />)}
            </>
          ) : <p className="text-sm text-ink-soft">No original passage available.</p>}
        </section>
      ) : <MoveStrip moves={movesOf(c)} />}

      {/* "Bullish on" names only its instrument; what else the claim is about follows after a dot, never under the stance. */}
      <footer className="relative z-10 mt-3 flex flex-wrap items-center gap-1.5 text-[12px]">
        {stance && stanceEntity && (
          <>
            <span className={`font-medium ${stance.text}`}>{stance.label} on</span>
            <Chip e={stanceEntity} />
          </>
        )}
        {stance && contextEntities.length > 0 && <span className="text-ink-faint">·</span>}
        {contextEntities.map((e) => (
          <Chip key={e.id} e={e} />
        ))}
        {(first || c.voices > 1) && (
          <span className="ml-auto flex items-center gap-3 text-ink-faint">
            {c.voices > 1 && <span>{c.voices} voices</span>}
            {first && (
              <span title={[...outlets].join(", ")}>
                {sourceName(first.episode.source_id, first.episode.url)}
                {outlets.size > 1 && ` +${outlets.size - 1}`}
              </span>
            )}
          </span>
        )}
      </footer>

      {detail && (
        <div className="mt-6 space-y-6">
          {(prediction || c.certainty !== "certain" || c.events.length > 0 || c.target) && (
            <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
              {c.target && <span className="rounded-md border border-line px-2 py-[3px] text-ink-soft">{c.target.replace("-", " ")}</span>}
              {!prediction && c.certainty !== "certain" && (
                <span className="rounded-md border border-line px-2 py-[3px] text-ink-soft">{c.certainty[0].toUpperCase() + c.certainty.slice(1)}</span>
              )}
              {c.events.map((ev) => (
                <span key={ev.id} className="rounded-md border border-dashed border-line px-2 py-[3px] text-ink-soft" title={ev.kind}>
                  {ev.name} · {ev.occurs_on}
                </span>
              ))}
            </div>
          )}
          {c.kind === "prediction" && (
            <div className="space-y-1 rounded-lg bg-surface p-4 text-sm">
              <p className="font-medium text-accent">{forecastLabel(c)}</p>
              {c.target_time && <p>Due {c.target_time}</p>}
              {prediction?.resolves_if && <p className="text-ink-soft">What would settle it · {prediction.resolves_if}</p>}
              {c.verdict_reason && <p>{c.verdict_reason}</p>}
              <Link className="inline-block text-accent hover:underline" href="/predictions">How forecasts are checked →</Link>
            </div>
          )}
          {c.moves.length > 0 && (
            <details>
              <summary className="cursor-pointer text-sm font-medium text-accent">Market context</summary>
              <MoveStrip moves={movesOf(c)} />
            </details>
          )}
          {c.supported_by.length + c.attacked_by.length > 0 && (
            <p className="text-[13px] text-ink-faint">
              {c.supported_by.length} claims for · {c.attacked_by.length} against
            </p>
          )}
        </div>
      )}
    </article>
  );
}
