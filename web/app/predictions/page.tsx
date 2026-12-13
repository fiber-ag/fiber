import { claimContext } from "@/lib/claims";
import Link from "next/link";
import { Box, Empty, Page, PageTabs, PageTitle } from "@/components/Page";
import { PredictionItem } from "@/components/PredictionList";
import { hitRates, predictionPage, MIN_SETTLED, type PredictionTab, type PredictionFilters } from "@/lib/predictions";

export const dynamic = "force-dynamic";

const STATUS = { open: "Open", resolved: "Resolved", inconclusive: "Inconclusive" };
const EMPTY = {
  open: "There are no open predictions yet.",
  resolved: "No predictions have been confirmed or disproved yet.",
  inconclusive: "No reviews have ended with insufficient evidence.",
};
const field = "block mt-1 h-10 rounded-lg border border-line bg-bg px-3 text-base sm:text-sm w-full min-w-0";
const link = "text-sm font-medium text-accent hover:underline";
type Params = Record<string, string | string[] | undefined>;

export default async function PredictionsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  const text = (s: Params[string]) => typeof s === "string" ? s.trim().slice(0, 120) : "";
  const tab: PredictionTab = params.tab === "resolved" || params.tab === "inconclusive" ? params.tab : "open";
  const filters: PredictionFilters = {
    speaker: text(params.speaker), topic: text(params.topic),
    deadline: params.deadline === "dated" || params.deadline === "undated" ? params.deadline : "any",
  };
  const filtered = filters.speaker || filters.topic || filters.deadline !== "any";
  const { rows, current, pages, counts } = await predictionPage(tab, filters, Number(params.page));
  const [rates, context] = await Promise.all([
    hitRates(rows.flatMap(r => r.speaker_id ? [r.speaker_id] : [])),
    claimContext(rows.filter(r => !r.counts || !r.speaker_name || !r.speaker_id).map(r => r.claim_id)),
  ]);
  const href = (status: PredictionTab, page = 1) => {
    const query = new URLSearchParams({ tab: status });
    if (page > 1) query.set("page", String(page));
    if (filters.speaker) query.set("speaker", filters.speaker);
    if (filters.topic) query.set("topic", filters.topic);
    if (filters.deadline !== "any") query.set("deadline", filters.deadline);
    return `/predictions?${query}`;
  };
  const tabs = (Object.keys(STATUS) as PredictionTab[]).map(key => ({
    href: href(key), label: `${STATUS[key]} · ${counts[key]}`, on: tab === key,
  }));

  return (
    <Page>
      <div className="max-w-[1080px]">
        <PageTitle>Predictions</PageTitle>
        <PageTabs label="Prediction status" tabs={tabs} />
        <details className="mb-4 rounded-xl bg-accent-chip px-4 py-3 text-sm text-accent">
          <summary className="cursor-pointer font-medium">How predictions are checked</summary>
          <p className="mt-2 max-w-prose">Each review compares the forecast with available evidence at its deadline. An inconclusive result means the evidence could not settle it. It never counts as a miss.</p>
          <p className="mt-2 max-w-prose">Only eligible predictions with verified speakers count. Accuracy appears after {MIN_SETTLED} confirmed or disproved results. Open predictions with no date appear last. Unchecked forecasts past their deadline stay off these lists.</p>
        </details>
        <form key={JSON.stringify(filters)} action="/predictions" className="mb-4 grid grid-cols-2 items-end gap-3 text-sm text-ink-soft sm:grid-cols-[1fr_1fr_auto_auto]">
          <input type="hidden" name="tab" value={tab} />
          <label className="min-w-0">Speaker<input name="speaker" type="search" defaultValue={filters.speaker} placeholder="Anyone" className={field} /></label>
          <label className="min-w-0">Topic<input name="topic" type="search" defaultValue={filters.topic} placeholder="Any topic" className={field} /></label>
          <label className="min-w-0">Deadline<select name="deadline" defaultValue={filters.deadline} className={field}>
            <option value="any">Any</option><option value="dated">Dated</option><option value="undated">No date</option>
          </select></label>
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className="h-10 rounded-lg bg-accent px-4 font-medium text-white">Apply</button>
            {filtered && <Link href={`/predictions?tab=${tab}`} className={link}>Reset</Link>}
          </div>
        </form>
        {rows.length ? (
          <Box><ul className="divide-y divide-line">
            {rows.map(p => <PredictionItem key={p.claim_id} p={p} outlet={context.get(p.claim_id)?.outlet} rate={p.speaker_id ? rates.get(p.speaker_id) : undefined} />)}
          </ul></Box>
        ) : (
          <Empty>{filtered ? "No predictions match these filters." : EMPTY[tab]}{" "}
            {tabs.filter(t => !t.on).map(t => <Link key={t.href} href={t.href} className={`${link} mx-2`}>{t.label} →</Link>)}
          </Empty>
        )}
        {pages > 1 && <nav aria-label="Prediction pages" className="mt-5 flex items-center justify-between text-sm">
          {current > 1 ? <Link className={link} href={href(tab, current - 1)}>← Previous</Link> : <span />}
          Page {current} of {pages}
          {current < pages ? <Link className={link} href={href(tab, current + 1)}>Next →</Link> : <span />}
        </nav>}
      </div>
    </Page>
  );
}
