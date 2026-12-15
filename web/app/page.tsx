import Link from "next/link";
import { redirect } from "next/navigation";
import { InfiniteList } from "@/components/InfiniteList";
import { OpposingViews } from "@/components/OpposingViews";
import { VoiceCard } from "@/components/VoicePost";
import { listClaims } from "@/lib/claims";
import { listTopics } from "@/lib/people";
import { compareHref, listDebates, voicePost, type VoicePost } from "@/lib/voices";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;

const VIEWS = {
  bullish: { label: "↗ Bullish", query: { stance: "bullish" } },
  bearish: { label: "↘ Bearish", query: { stance: "bearish" } },
  predictions: { label: "Predictions", query: { kind: "prediction" } },
} as const;
type View = keyof typeof VIEWS;
type Filter = { view: View | null; topic: string | null };

async function voiceBatch({ view, topic }: Filter, cursor: string | null) {
  const page = await listClaims({ kind: "opinion", ...(view && { kind: null, ...VIEWS[view].query }), latestByPerson: true, entity: topic, limit: 21, cursor });
  const feed = page.claims.flatMap(c => voicePost(c) ?? []);
  const priority = (post: (typeof feed)[number]) => Number(!!post.quote) * 2 + Number(!!post.claim.stance);
  feed.sort((a, b) => priority(b) - priority(a));
  return { feed, next: page.next_cursor };
}

export default async function HomePage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) for (const x of [v ?? []].flat()) params.append(k, x);
  if (["scope", "kind", "sort", "source"].some(k => params.has(k))) redirect(`/following?${params}`);
  if (params.has("list") || params.has("q")) redirect(`/topics?${params}`);
  const view = params.get("view");
  const filter: Filter = { view: view && view in VIEWS ? view as View : null, topic: params.get("topic") };
  const [{ feed, next }, debates, topics] = await Promise.all([
    voiceBatch(filter, params.get("cursor")),
    listDebates(6),
    listTopics({ limit: 6 }),
  ]);
  async function moreVoices(cursor: string) {
    "use server";
    const { feed, next } = await voiceBatch(filter, cursor);
    return { rows: feed.map(post => ({ id: post.claim.id, content: <VoiceCard post={post} /> })), next };
  }
  const voice = ({ person, quote, claim }: VoicePost) => ({
    id: claim.id, name: person.name, image: person.image, headline: person.headline ?? null, excerpt: quote ? `“${quote}”` : claim.statement,
  });
  const cards = debates.map(({ topic, counts, bullish, bearish }) => ({
    id: topic.id, topic: topic.name, href: compareHref(topic.id), counts,
    bullish: bullish.map(voice), bearish: bearish.map(voice),
  }));
  const chips = [
    { href: "/", label: "All", on: !filter.view && !filter.topic },
    ...Object.entries(VIEWS).map(([id, v]) => ({ href: `/?view=${id}`, label: v.label, on: id === filter.view })),
    ...topics.map(t => ({ href: `/?topic=${encodeURIComponent(t.id)}`, label: t.name, on: t.id === filter.topic })),
  ];
  return (
    <div className="min-h-screen bg-white text-[#171923] [--accent:#4054db] [--ink:#171923]">
      <div className="mx-auto max-w-[1490px] px-4 pt-7 pb-12 sm:px-[4%] sm:pt-9">
        <OpposingViews debates={cards} />
        <section aria-labelledby="voices-heading" className="mt-10 sm:mt-12">
          <h2 id="voices-heading" className="text-2xl font-semibold tracking-[-0.03em]">Latest voices</h2>
          <nav aria-label="Filter voices" className="mt-4 mb-5 flex flex-wrap gap-2">
            {chips.map(chip => (
              <Link key={chip.href} href={chip.href} scroll={false} aria-current={chip.on ? "true" : undefined}
                className={`rounded-full px-3.5 py-1.5 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${chip.on ? "bg-[#171923] text-white" : "border border-line hover:bg-surface"}`}>
                {chip.label}
              </Link>
            ))}
          </nav>
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
            {feed.map(post => <VoiceCard key={post.claim.id} post={post} />)}
            {next && <InfiniteList key={`${filter.view}|${filter.topic}`} cursor={next} initialIds={feed.map(p => p.claim.id)} loadAction={moreVoices} />}
          </div>
          {!feed.length && !next && (
            <div className="py-10 text-ink-soft">
              No matching voices here.{" "}
              <Link href="/" scroll={false} className="text-accent hover:underline">See all voices →</Link>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
