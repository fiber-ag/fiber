import Link from "next/link";
import { Avatar } from "./Avatar";
import { EntityChip } from "./EntityChip";
import { MoveStrip } from "./MoveStrip";
import type { ClaimView } from "@/lib/claims";
import { entityHref, formatAgo, idType, sourceName, withoutSpeaker } from "@/lib/format";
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

export function ClaimCard({ claim: c }: { claim: ClaimView }) {
  const speaker = c.speakers[0] ?? null;
  const first = c.evidence[0];
  const subject = !speaker ? c.entities[0] : undefined;
  const image = speaker?.image ?? subject?.image ?? null;
  const name = speaker?.name ?? subject?.name ?? (first ? sourceName(first.episode.source_id, first.episode.url) : "Fiber");
  const headId = speaker?.entity_id ?? subject?.id ?? null;
  const href = headId ? entityHref({ id: headId, type: idType(headId) }) : null;
  const outlets = new Set(c.evidence.map((e) => sourceName(e.episode.source_id, e.episode.url)));
  const live = first?.episode.kind === "stream";
  const stanceEntity = c.stance ? c.entities.find((e) => e.id === c.stance!.entity_id && e.tradable) : undefined;
  const stance = c.stance && stanceEntity ? STANCE[c.stance.value] : null;
  // The speaker is never among what the claim is about; the stance's instrument has its own place in the footer.
  const contextEntities = c.entities.filter((e) => e.id !== speaker?.entity_id && e.id !== stanceEntity?.id).slice(0, 3);
  const statement = withoutSpeaker(c.statement, speaker?.name);

  return (
    <article className="relative py-5" data-claim={c.id}>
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
          {live && <span className="shrink-0 rounded-[3px] border border-bear/40 px-1 text-[10.5px] tracking-wide text-bear">LIVE</span>}
          <span className="shrink-0 text-ink-faint">·</span>
          <time className="shrink-0 text-ink-faint" dateTime={c.first_said_at} title={new Date(c.first_said_at).toUTCString()} suppressHydrationWarning>
            {ago(c.first_said_at)}
          </time>
        </p>
        {speaker?.headline && <p className="truncate text-[13px] leading-5 text-ink-soft" data-speaker-headline>{speaker.headline}</p>}
        </div>
      </header>

      <Link href={`/claims/${c.id}`} className="mt-2.5 block text-[16px] leading-[1.45] text-ink after:absolute after:inset-0">
        {statement}
      </Link>
      {c.condition && <p className="mt-1 text-[13px] text-ink-soft">{/^if\b/i.test(c.condition) ? c.condition : `If ${c.condition}`}</p>}

      <MoveStrip moves={movesOf(c)} />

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
    </article>
  );
}
