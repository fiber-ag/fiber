import { listClaims, type ClaimView } from "@/lib/claims";

export const dynamic = "force-dynamic";

const pct = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
const tone = (n: number) => (n > 0 ? "text-bull" : n < 0 ? "text-bear" : "text-ink-soft");
const BENCHMARK: Record<string, string> = { bitcoin: "BTC", ethereum: "ETH", solana: "SOL" };
const STANCE = { bullish: "text-bull", bearish: "text-bear", neutral: "text-ink-soft" };

function Claim({ claim }: { claim: ClaimView }) {
  const sources = new Set(claim.evidence.map((e) => e.episode.id)).size;
  const names = new Map(claim.entities.map((e) => [e.id, e.name]));
  return (
    <li className="space-y-2 border-b border-line py-4">
      <p className="text-[15px] font-medium leading-snug">{claim.statement}</p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-faint">
        {claim.stance && (
          <span className={`font-medium uppercase tracking-wide ${STANCE[claim.stance.value]}`}>
            {claim.stance.value} on {names.get(claim.stance.entity_id) ?? claim.stance.entity_id}
          </span>
        )}
        <span>{claim.speakers.map((s) => s.name).join(", ") || "unknown speaker"}</span>
        {claim.voices > 1 && <span>said by {claim.voices} people</span>}
        {sources > 1 && <span>in {sources} sources</span>}
        {claim.supported_by.length > 0 && <span>supported by {claim.supported_by.length}</span>}
        {claim.attacked_by.length > 0 && <span>attacked by {claim.attacked_by.length}</span>}
        {claim.supports.length > 0 && <span>supports {claim.supports.length} {claim.supports.length === 1 ? "claim" : "claims"}</span>}
        {claim.attacks.length > 0 && <span>attacks {claim.attacks.length} {claim.attacks.length === 1 ? "claim" : "claims"}</span>}
      </div>
      {claim.entities.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {claim.entities.map((e) => (
            <span key={e.id} className="rounded-full bg-accent-chip px-2 py-0.5 text-[11px] font-medium text-accent">{e.name}</span>
          ))}
        </div>
      )}
      {claim.events.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {claim.events.map((e) => (
            <span key={e.id} className="rounded-full border border-line px-2 py-0.5 text-[11px] text-ink-soft tabular-nums">
              {e.name} · {e.occurs_on}
            </span>
          ))}
        </div>
      )}
      {claim.evidence.map((quote) => (
        <blockquote key={quote.span_id} className="border-l-2 border-line pl-3 text-[13px] text-ink-soft">
          <a href={quote.episode.url} target="_blank" rel="noreferrer" className="hover:text-ink">&ldquo;{quote.quote}&rdquo;</a>
          <span className="ml-2 text-[11px] text-ink-faint">
            {quote.episode.title}
            {quote.re_report_of && " · re-report"}
          </span>
        </blockquote>
      ))}
      {claim.moves.length > 0 && (
        <div className="space-y-0.5 text-[12px]">
          {claim.moves.map((m) => (
            <div key={`${m.target}-${m.window}`} className="font-mono">
              {(m.entity_id && names.get(m.entity_id)) || m.target} <span className={tone(m.pct_move)}>{pct(m.pct_move)}</span> vs {BENCHMARK[m.benchmark] ?? m.benchmark}{" "}
              <span className={tone(m.benchmark_pct)}>{pct(m.benchmark_pct)}</span> · {m.window} after{m.via ? ` · via ${m.via}` : ""}
            </div>
          ))}
          <div className="text-[11px] text-ink-faint">Price data: CoinGecko</div>
        </div>
      )}
    </li>
  );
}

/** Live claims from the knowledge graph, newest first; the same data agents read at /api/claims. */
export default async function FeedPage() {
  const { claims } = await listClaims({});
  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">Claims</h1>
      <p className="mt-1 text-[13px] text-ink-faint">What people said, with the quote and the price move after.</p>
      {claims.length ? <ul className="mt-4 rounded-xl border border-line bg-bg px-5 [&>li:last-child]:border-b-0">{claims.map((c) => <Claim key={c.id} claim={c} />)}</ul> : <p className="mt-6 text-[13px] text-ink-faint">No claims yet.</p>}
    </div>
  );
}
