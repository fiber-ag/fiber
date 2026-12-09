import Link from "next/link";
import { notFound } from "next/navigation";
import { EntityAbout, EntityHeader, hasAbout } from "@/components/EntityHeader";
import { ClaimFeed } from "@/components/ClaimFeed";
import { listClaims } from "@/lib/claims";
import { filterParams, parseFilter } from "@/lib/filters";
import { getEntity } from "@/lib/queries";
import { PredictionItem } from "@/components/PredictionList";
import { getSpeakerHitRate, listSpeakerPredictions, MIN_SETTLED } from "@/lib/predictions";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const TABS = [
  { id: "said", label: "Said by them" },
  { id: "about", label: "About them" },
] as const;

export default async function PersonPage({ params, searchParams }: Props) {
  const id = decodeURIComponent((await params).id);
  const entity = await getEntity(id);
  if (!entity || entity.type !== "person") notFound();
  const sp = await searchParams;
  const filter = parseFilter(sp);
  const tab = sp.tab === "about" ? "about" : "said";
  const basePath = `/people/${encodeURIComponent(id)}`;
  const scope: Record<string, string> = tab === "said" ? { speaker: id } : { entity: id };
  const feed = await listClaims({ ...scope, q: filter.q });
  const [rate, predictions] = await Promise.all([getSpeakerHitRate(id), listSpeakerPredictions(id)]);
  const settled = predictions.filter((p) => p.verdict === "true" || p.verdict === "false");
  const open = predictions.filter((p) => p.verdict === null);
  const unresolved = predictions.filter((p) => p.verdict === "unresolved");
  const groups = [
    { label: "Settled", rows: settled },
    { label: "Open", rows: open },
    { label: "Unresolved", rows: unresolved },
  ];
  const tail = [rate.unresolved && `${rate.unresolved} unresolved`, `${rate.open} open`].filter(Boolean);
  const line =
    rate.rate !== null
      ? [`${rate.hits} of ${rate.settled} came true`, ...tail].join(" · ")
      : [`${rate.settled} settled`, `${rate.open} open`].join(" · ");
  const query = new URLSearchParams({ ...scope, ...(filter.q && { q: filter.q }) }).toString();

  return (
    <div className="mx-auto max-w-6xl space-y-8">
      <EntityHeader entity={entity} />
      <div className={`grid gap-10 ${hasAbout(entity) ? "lg:grid-cols-[minmax(0,1fr)_280px]" : "max-w-3xl"}`}>
        <div className="min-w-0 space-y-5">
          {predictions.length > 0 && (
            <section className="space-y-3" aria-label="Video predictions">
              <div>
                <h2 className="text-[15px] font-semibold text-ink">Video predictions</h2>
                <p className="text-[12px] text-ink-faint">from Solana videos only; a rate shows from {MIN_SETTLED} settled</p>
                <p className="mt-1 text-[14px] text-ink">{line}</p>
              </div>
              {groups.map(
                (g) =>
                  g.rows.length > 0 && (
                    <div key={g.label}>
                      <h3 className="text-[13px] font-medium text-ink-soft">
                        {g.label} ({g.rows.length})
                      </h3>
                      <ul className="divide-y divide-line border-y border-line">
                        {g.rows.map((p) => (
                          <PredictionItem key={p.claim_id} p={p} showSpeaker={false} />
                        ))}
                      </ul>
                    </div>
                  ),
              )}
            </section>
          )}
          <nav className="flex gap-1 border-b border-line" aria-label="Claims by or about">
            {TABS.map((t) => {
              const q = filterParams(filter);
              q.set("tab", t.id);
              return (
                <Link
                  key={t.id}
                  href={`${basePath}?${q}`}
                  scroll={false}
                  aria-current={tab === t.id ? "page" : undefined}
                  className={`-mb-px border-b-2 px-3 py-2 text-[13px] font-medium ${
                    tab === t.id ? "border-accent text-ink" : "border-transparent text-ink-soft hover:text-ink"
                  }`}
                >
                  {t.label}
                </Link>
              );
            })}
          </nav>
          <ClaimFeed key={query} initial={feed.claims} cursor={feed.next_cursor} query={query} />
        </div>
        {hasAbout(entity) && (
          <aside className="order-first lg:order-none">
            <div className="lg:sticky lg:top-6">
              <EntityAbout entity={entity} />
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
