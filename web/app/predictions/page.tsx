import { PredictionItem } from "@/components/PredictionList";
import { listOpenPredictions } from "@/lib/predictions";

export const dynamic = "force-dynamic";

/** Predictions from Solana videos whose target date has not passed and that nobody has settled yet, soonest target first. */
export default async function PredictionsPage() {
  const rows = await listOpenPredictions();
  return (
    <div className="mx-auto max-w-3xl space-y-5 pt-6">
      <div className="space-y-1">
        <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">Predictions</h1>
        <p className="text-[14px] text-ink-faint">
          Open predictions from Solana videos, soonest target date first. Undated ones come last. Past-due predictions that were never
          checked are left out.
        </p>
      </div>
      {rows.length === 0 ? (
        <p className="py-16 text-center text-ink-soft">No open predictions yet.</p>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg">
          {rows.map((p) => (
            <PredictionItem key={p.claim_id} p={p} />
          ))}
        </ul>
      )}
    </div>
  );
}
