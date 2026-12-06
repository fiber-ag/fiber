import Link from "next/link";
import { Avatar } from "./Avatar";
import { EntityChip } from "./EntityChip";
import { MoveStrip } from "./MoveStrip";
import type { ClaimView } from "@/lib/claims";
import { entityHref, formatAgo, idType, sourceName } from "@/lib/format";
import type { SignalMove } from "@/lib/signal-moves";

const ago = (iso: string) => formatAgo(iso, Date.now()).replace(" ago", "");
const BENCHMARK: Record<string, string> = { bitcoin: "BTC", ethereum: "ETH", solana: "SOL" };
const clock = (iso: string) => new Date(iso).toISOString().slice(11, 16) + " UTC";
const STANCE: Record<string, { label: string; text: string; box: string }> = {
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

/**
 * One resolved claim from the agent pipeline: who said it, the statement, its first verbatim quote with the source,
 * then its lean, what it names and how many sources carry it.
 */
export function ClaimCard({ claim: c }: { claim: ClaimView }) {
  const speaker = c.speakers[0] ?? null;
  const first = c.evidence[0];
  const subject = !speaker ? c.entities[0] : undefined;
  const image = speaker?.image ?? subject?.image ?? null;
  const name = speaker?.name ?? subject?.name ?? (first ? sourceName(first.episode.source_id) : "Fiber");
  const headId = speaker?.entity_id ?? subject?.id ?? null;
  const href = headId ? entityHref({ id: headId, type: idType(headId) }) : null;
  const outlets = new Set(c.evidence.map((e) => e.episode.source_id));
  const live = first?.episode.kind === "stream";
  // The stance is about what the claim names, so the speaker is never among them.
  const about = c.entities.filter((e) => e.id !== speaker?.entity_id).slice(0, 5);
  const prediction = c.prediction && typeof c.prediction === "object" ? (c.prediction as { resolves_if?: string | null }) : null;

  return (
    <article className="rounded-2xl border border-line bg-bg p-4 transition-shadow hover:shadow-[0_2px_12px_rgba(11,16,32,0.06)]" data-claim={c.id}>
      <header className="flex items-center gap-3">
        {href ? (
          <Link href={href} className="shrink-0">
            <Avatar name={name} image={image} person={!subject || subject.type === "person"} className="size-10 text-[13px]" />
          </Link>
        ) : (
          <Avatar name={name} image={null} className="size-10 text-[13px]" />
        )}
        <div className="min-w-0 flex-1 leading-5">
          <p className="flex items-center gap-1.5 text-[15px]">
            {href ? (
              <Link href={href} className="truncate font-semibold text-ink hover:underline">{name}</Link>
            ) : (
              <span className="truncate font-semibold text-ink">{name}</span>
            )}
            {c.speakers.length > 1 && <span className="shrink-0 text-[13px] text-ink-faint">+{c.speakers.length - 1}</span>}
          </p>
          <p className="flex items-center gap-1 text-[13px] text-ink-faint">
            {first && <span className="min-w-0 truncate">{sourceName(first.episode.source_id)}</span>}
            {live && <span className="shrink-0 rounded bg-bear/10 px-1.5 text-[11px] font-semibold text-bear">LIVE</span>}
            <span>·</span>
            <time dateTime={c.first_said_at} title={new Date(c.first_said_at).toUTCString()} suppressHydrationWarning>
              {ago(c.first_said_at)}
            </time>
          </p>
        </div>
      </header>

      <p className="mt-3 text-[16px] leading-[1.45] font-medium text-ink">{c.statement}</p>
      {c.condition && <p className="mt-1 text-[13px] text-ink-soft">{/^if\b/i.test(c.condition) ? c.condition : `If ${c.condition}`}</p>}

      {first?.quote && (
        <a
          href={first.episode.url}
          target="_blank"
          rel="noreferrer"
          className="mt-3 block rounded-xl border-l-[3px] border-accent/40 bg-surface px-3.5 py-2.5 transition-colors hover:bg-sunk"
        >
          <p className="line-clamp-4 text-[14px] leading-relaxed text-ink-soft">“{first.quote}”</p>
          <p className="mt-1.5 flex items-center gap-1.5 text-[12px] text-ink-faint">
            <span className="shrink-0 font-semibold text-ink-soft">{sourceName(first.episode.source_id)}</span>
            {live ? <span className="shrink-0">· at {clock(first.said_at)}</span> : <span className="min-w-0 truncate">· {first.episode.title}</span>}
          </p>
        </a>
      )}

      <MoveStrip moves={movesOf(c)} />

      {prediction && (
        <div className="mt-3 rounded-xl border border-accent/25 bg-accent-chip/40 px-3.5 py-2 text-[13px] leading-snug">
          <span className="font-semibold text-accent">Prediction · {c.certainty}</span>
          {prediction.resolves_if && <span className="text-ink-soft"> · resolves if: {prediction.resolves_if}</span>}
          {c.target_time && <span className="text-ink-faint"> · by {c.target_time}</span>}
        </div>
      )}

      <footer className="mt-3 space-y-2 text-[12px]">
        {/* The stance belongs to the names beside it: one group reads "Bearish on Anthropic, OpenAI". */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`inline-flex flex-wrap items-center gap-1.5 rounded-full py-1 pr-1 pl-2.5 ${STANCE[c.stance]?.box ?? STANCE.neutral.box}`}>
            <span className={`font-semibold ${STANCE[c.stance]?.text ?? STANCE.neutral.text}`}>
              {STANCE[c.stance]?.label ?? STANCE.neutral.label}
              {about.length > 0 && " on"}
            </span>
            {about.map((e) => (
              <EntityChip key={e.id} id={e.id} name={e.name} image={e.image} person={e.type === "person"} href={entityHref({ id: e.id, type: idType(e.id) })} />
            ))}
            {about.length === 0 && <span className="pr-1.5" />}
          </span>
          {c.target && <span className="text-ink-faint">· {c.target.replace("-", " ")}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {!prediction && c.certainty !== "certain" && (
            <span className="rounded-full bg-sunk px-2.5 py-1 font-medium text-ink-soft">{c.certainty[0].toUpperCase() + c.certainty.slice(1)}</span>
          )}
          {c.events.map((ev) => (
            <span key={ev.id} className="rounded-full border border-dashed border-line px-2.5 py-[3px] text-ink-soft" title={ev.kind}>
              {ev.name} · {ev.occurs_on}
            </span>
          ))}
          <span className="ml-auto flex items-center gap-3 text-ink-faint">
          {outlets.size > 1 && <span title={[...outlets].map(sourceName).join(", ")}>{outlets.size} sources</span>}
          {c.voices > 1 && <span>{c.voices} voices</span>}
          {c.supported_by.length + c.attacked_by.length > 0 && (
            <span>
              {c.supported_by.length} for · {c.attacked_by.length} against
            </span>
          )}
          </span>
        </div>
      </footer>
    </article>
  );
}
