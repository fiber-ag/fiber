import Link from "next/link";
import { redirect } from "next/navigation";
import { InfiniteList } from "@/components/InfiniteList";
import { Avatar } from "@/components/Avatar";
import { Menu } from "@/components/Menu";
import { FollowButton } from "@/components/Prefs";
import { TrendingTopics } from "@/components/TrendingTopics";
import { VoiceRow } from "@/components/VoicePost";
import { listClaims, listVoices } from "@/lib/claims";
import { listTopics } from "@/lib/people";
import { readPrefs } from "@/lib/prefs-server";
import { compareHref, comparisons, timelineHref, voicePost, type Comparison } from "@/lib/voices";

export const dynamic = "force-dynamic";

const tabs = [
  ["", "For you"],
  ["following", "Following"],
] as const;
type Params = Record<string, string | string[] | undefined>;

function Highlight({ pair }: { pair: Comparison }) {
  return (
    <Link
      href={compareHref(pair.topic.id)}
      className="group block rounded-[18px] bg-[#eef1ff] p-6 text-[#222953] transition-colors hover:bg-[#e4e9ff]"
    >
      <p className="font-mono text-xs font-semibold tracking-widest text-[#475bd3] uppercase">Opposing views</p>
      <h2 className="my-3 text-xl leading-tight font-semibold tracking-tight">What’s next for {pair.topic.name}?</h2>
      <div className="flex items-center text-sm">
        {[pair.bullish, pair.bearish].map(({ person }) => (
          <Avatar key={person.id} {...person} className="-mr-2 size-10 border-2 border-white text-xs" />
        ))}
        <span className="ml-5">
          {pair.bullish.person.name} and {pair.bearish.person.name}
        </span>
      </div>
      <div className="mt-4 text-sm font-semibold text-[#4054db] group-hover:underline">Compare views ↗</div>
    </Link>
  );
}

async function voiceBatch(following: boolean, topic: string | null, people: string[], cursor: string | null) {
  const page = following && !people.length
    ? { claims: [], next_cursor: null }
    : await listClaims({ kind: "opinion", latestByPerson: !following, speakers: following ? people : undefined, entity: topic, limit: 20, cursor });
  const feed = page.claims.flatMap((c) => {
    const speaker = following ? c.speakers.find((s) => s.entity_id && people.includes(s.entity_id)) : undefined;
    return voicePost(c, speaker?.entity_id ?? undefined) ?? [];
  });
  if (!following) {
    const priority = (post: (typeof feed)[number]) =>
      Number(people.includes(post.person.id)) * 4 + Number(!!post.quote) * 2 + Number(!!post.claim.stance);
    feed.sort((a, b) => priority(b) - priority(a));
  }
  return { feed, next: page.next_cursor };
}

export default async function HomePage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) for (const x of [v ?? []].flat()) params.append(k, x);
  if (["scope", "kind", "sort", "source"].some((k) => params.has(k))) redirect(`/following?${params}`);
  if (params.has("list") || params.has("q")) redirect(`/topics?${params}`);
  const tab = tabs.find(([key]) => key === sp.tab)?.[0] ?? "";
  const topic = params.get("topic");
  const prefs = await readPrefs();
  const following = tab === "following";
  const [{ feed, next }, pairs, people, topics] = await Promise.all([
    voiceBatch(following, topic, prefs.people, params.get("cursor")),
    comparisons(),
    listVoices(["person"]),
    listTopics({ limit: 10 }),
  ]);
  async function moreVoices(cursor: string) {
    "use server";
    const { feed, next } = await voiceBatch(following, topic, (await readPrefs()).people, cursor);
    return { rows: feed.map(post => ({ id: post.claim.id, content: <VoiceRow post={post} /> })), next };
  }
  const suggestions = people
    .filter((p) => p.said && !prefs.people.includes(p.id))
    .sort((a, b) => Number(!!b.image) - Number(!!a.image) || b.said - a.said)
    .slice(0, 5);
  const pair = topic ? pairs.find((p) => p.topic.id === topic) : pairs[0];
  const featured = !tab && pair ? [pair.bullish, pair.bearish].filter((p) => p.claim.kind === "opinion" && p.quote) : [];
  const posts = [
    ...(params.has("cursor") ? [] : featured),
    ...feed.filter((p) => !featured.some((f) => f.claim.id === p.claim.id)),
  ];
  function href(view: string, id: string | null) {
    const q = new URLSearchParams();
    if (view) q.set("tab", view);
    if (id) q.set("topic", id);
    return q.size ? `/?${q}` : "/";
  }
  return (
    <div className="min-h-screen bg-white text-[#171923] [--accent:#4054db] [--ink:#171923]">
      <div className="mx-auto grid max-w-[1232px] gap-7 px-5 py-8 sm:px-10 lg:grid-cols-[minmax(0,1.85fr)_minmax(300px,1fr)] lg:gap-10">
        <section className="min-w-0 lg:border-r lg:border-line lg:pr-12">
          <div className="flex items-center justify-between">
            <h1 className="text-3xl leading-tight font-semibold tracking-tight">Voices</h1>
            {pair && (
              <Link href={compareHref(pair.topic.id)} className="text-sm font-medium text-accent lg:hidden">
                Compare {pair.topic.name} ↗
              </Link>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-4 border-b border-line">
            <nav aria-label="Voices" className="flex gap-5 sm:gap-7 text-sm">
              {tabs.map(([key, label]) => (
                <Link
                  key={key}
                  href={href(key, topic)}
                  aria-current={tab === key ? "page" : undefined}
                  className={`border-b-2 py-3 font-medium ${tab === key ? "border-accent text-accent" : "border-transparent text-[#686c79] hover:text-ink"}`}
                >
                  {label}
                </Link>
              ))}
            </nav>
            <div className="ml-auto">
              <Menu
                label="Topic"
                items={[{ id: null, name: "All topics" }, ...topics].map((t) => ({
                  href: href(tab, t.id),
                  label: t.name,
                  on: t.id === topic,
                }))}
              />
            </div>
          </div>
          {posts.map((post) => (
            <VoiceRow key={post.claim.id} post={post} />
          ))}
          {!posts.length && !next && (
            <div className="py-10 text-ink-soft">
              {following && !prefs.people.length ? "Follow people to see their opinions here." : "No matching views here."}{" "}
              <Link href={following ? "/people" : "/"} className="text-accent hover:underline">
                {following ? "Find people" : "See all voices"} →
              </Link>
            </div>
          )}
          {next && (
            <InfiniteList key={JSON.stringify([tab, topic, next, following && prefs.people])}
              cursor={next} initialIds={posts.map(p => p.claim.id)} loadAction={moreVoices} />
          )}
        </section>
        <aside className="space-y-5 max-lg:hidden lg:sticky lg:top-24 lg:max-h-[calc(100dvh-7rem)] lg:self-start lg:overflow-y-auto">
          {pair && <Highlight pair={pair} />}
          <TrendingTopics />
          {!!suggestions.length && (
            <section className="min-w-0">
              <h2 className="mb-2 text-lg font-semibold tracking-tight">People to follow</h2>
              {suggestions.map((p) => (
                <div key={p.id} className="flex items-center justify-between gap-3 py-2.5">
                  <Link href={timelineHref(p.id)} className="flex min-w-0 items-center gap-3 hover:underline">
                    <Avatar name={p.name} image={p.image} className="size-10 text-sm" />
                    <div className="min-w-0">
                      <p className="truncate text-[15px] font-semibold">{p.name}</p>
                      <p className="truncate text-[13px] text-[#686c79]">{p.roles[0]?.org || p.headline || `${p.said} statements`}</p>
                    </div>
                  </Link>
                  <FollowButton id={p.id} name={p.name} size="sm" />
                </div>
              ))}
              <Link className="mt-3 block text-sm font-medium text-accent hover:underline" href="/people">
                Browse people →
              </Link>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
