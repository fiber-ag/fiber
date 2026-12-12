import { Box, Label, Page, PageTabs, PageTitle } from "@/components/Page";
import { PredictionItem } from "@/components/PredictionList";
import { hitRates, listPredictions, MIN_SETTLED, type PredictionTab } from "@/lib/predictions";

export const dynamic = "force-dynamic";

const EMPTY: Record<PredictionTab, string> = {
  open: "No open predictions right now. A prediction from a talk shows here until its target date.",
  resolved: "No predictions have been confirmed or disproved yet.",
  inconclusive: "No predictions have been marked inconclusive.",
};

/** Predictions from talks: open ones soonest target first, or resolved ones with their outcome, each with its speaker's record. */
export default async function PredictionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).tab;
  const tab: PredictionTab = raw === "resolved" || raw === "inconclusive" ? raw : "open";
  const rows = await listPredictions(tab);
  const rates = await hitRates(rows.flatMap((r) => (r.speaker_id ? [r.speaker_id] : [])));
  const tabs = [
    { href: "/predictions", label: "Open", on: tab === "open" },
    { href: "/predictions?tab=resolved", label: "Resolved", on: tab === "resolved" },
    { href: "/predictions?tab=inconclusive", label: "Inconclusive", on: tab === "inconclusive" },
  ];

  return (
    <Page>
      <PageTitle>Predictions</PageTitle>
      <p className="mt-3 max-w-[640px] text-[17px] leading-relaxed text-ink-soft">
        Hear the original prediction, check its deadline and see what happened.
      </p>
      <PageTabs label="Prediction status" tabs={tabs} />
      <div className="grid gap-[26px] lg:grid-cols-[minmax(0,1fr)_316px]">
        <div className="min-w-0">
          {rows.length ? (
            <Box>
              <ul className="divide-y divide-line">
                {rows.map((p) => (
                  <PredictionItem key={p.claim_id} p={p} rate={p.speaker_id ? rates.get(p.speaker_id) : undefined} />
                ))}
              </ul>
            </Box>
          ) : (
            <p className="rounded-[16px] border border-line bg-bg px-6 py-14 text-center text-[16px] text-ink-soft">{EMPTY[tab]}</p>
          )}
        </div>
        <aside>
          <Box className="p-[25px]">
            <Label>How records are kept</Label>
            <ul className="mt-3 space-y-3 text-[15px] leading-snug text-ink-soft">
              <li>Only predictions with a verified speaker count toward their record.</li>
              <li>Accuracy appears after {MIN_SETTLED} confirmed or disproved predictions. Inconclusive results never count.</li>
              <li>
                {tab === "open"
                  ? "Open predictions appear in deadline order, with undated ones last."
                  : "Reviewed predictions appear with the latest target dates first."}{" "}
                Past-due predictions that were never checked are left out.
              </li>
            </ul>
          </Box>
        </aside>
      </div>
    </Page>
  );
}
