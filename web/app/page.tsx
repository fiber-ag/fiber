import Link from "next/link";
import { redirect } from "next/navigation";
import { InfiniteList } from "@/components/InfiniteList";
import { OpposingViews } from "@/components/OpposingViews";
import { Menu } from "@/components/Menu";
import { VoiceRow } from "@/components/VoicePost";
import { listClaims } from "@/lib/claims";
import { listTopics } from "@/lib/people";
import { compareHref, comparisons, voicePost, type VoicePost } from "@/lib/voices";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;

async function voiceBatch(topic: string | null, cursor: string | null) {
  const page = await listClaims({ kind: "opinion", latestByPerson: true, entity: topic, limit: 20, cursor });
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
  const topic = params.get("topic");
  const [{ feed, next }, pairs, topics] = await Promise.all([
    voiceBatch(topic, params.get("cursor")),
    comparisons(),
    listTopics({ limit: 10 }),
  ]);
  async function moreVoices(cursor: string) {
    "use server";
    const { feed, next } = await voiceBatch(topic, cursor);
    return { rows: feed.map(post => ({ id: post.claim.id, content: <VoiceRow post={post} /> })), next };
  }
  const side = ({ person, quote, claim }: VoicePost) => ({
    name: person.name, image: person.image, excerpt: quote ? `“${quote}”` : claim.statement,
  });
  const cards = pairs.map(({ topic, bullish, bearish }) => ({
    href: compareHref(topic.id), topic: topic.name, bullish: side(bullish), bearish: side(bearish),
  }));
  return (
    <div className="min-h-screen bg-white text-[#171923] [--accent:#4054db] [--ink:#171923]">
      <div className="mx-auto max-w-[1200px] px-5 pt-7 pb-12 sm:px-8 sm:pt-9">
        <OpposingViews pairs={cards} />
        <section aria-labelledby="voices-heading" className="mx-auto mt-8 max-w-[720px] sm:mt-10">
          <div className="flex items-center justify-between gap-4 border-b border-line pb-3">
            <h2 id="voices-heading" className="text-2xl font-semibold tracking-[-0.03em]">Voices</h2>
            <Menu label="Topic" items={[{ id: null, name: "All topics" }, ...topics].map(t => ({
              href: t.id ? `/?topic=${encodeURIComponent(t.id)}` : "/",
              label: t.name,
              on: t.id === topic,
            }))} />
          </div>
          {feed.map(post => <VoiceRow key={post.claim.id} post={post} />)}
          {!feed.length && !next && (
            <div className="py-10 text-ink-soft">
              No matching views here.{" "}
              <Link href="/" className="text-accent hover:underline">See all voices →</Link>
            </div>
          )}
          {next && <InfiniteList key={topic} cursor={next} initialIds={feed.map(p => p.claim.id)} loadAction={moreVoices} />}
        </section>
      </div>
    </div>
  );
}
