import Link from "next/link";
import { notFound } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { FollowButton, SaveButton } from "@/components/Prefs";
import { Source, Words } from "@/components/VoicePost";
import { listClaims } from "@/lib/claims";
import { peopleByIds } from "@/lib/people";
import { topicsOf } from "@/lib/posts";
import { timelineHref, voicePost } from "@/lib/voices";

export const dynamic = "force-dynamic";

const tabs = [
  ["", "All statements"],
  ["opinion", "Opinions"],
  ["prediction", "Predictions"],
] as const;
const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string; cursor?: string }>;
};

export default async function Timeline({ params, searchParams }: Props) {
  const id = decodeURIComponent((await params).id);
  const sp = await searchParams;
  const tab = tabs.find(([key]) => key === sp.tab)?.[0] ?? "";
  const [[person], page] = await Promise.all([
    peopleByIds([id]),
    listClaims({ speakers: [id], kind: tab || undefined, cursor: typeof sp.cursor === "string" ? sp.cursor : null, limit: 20 }),
  ]);
  if (!person) notFound();
  const posts = page.claims.flatMap((c) => voicePost(c, id) ?? []);
  const topics = new Map<string, string>();
  for (const post of posts) for (const t of topicsOf(post.claim)) topics.set(t.id, t.name);
  const base = timelineHref(id);
  return (
    <div className="min-h-screen bg-[#fbfaf7] text-[#201e26] [--accent:#674db0] [--line:#dfddd8]">
      <div className="mx-auto grid max-w-[1232px] gap-8 px-5 py-8 sm:px-10 md:grid-cols-[29%_1fr] md:gap-12 md:py-11">
        <aside className="min-w-0 self-start md:sticky md:top-28">
          <div className="flex items-center gap-4 md:block">
            <Avatar
              {...person}
              portrait
              className="size-24 rounded-[16px] text-3xl md:aspect-[1.3] md:h-auto md:w-full md:text-5xl"
            />
            <div>
              <h1 className="text-3xl leading-tight font-semibold tracking-tight md:mt-5 lg:text-[38px]">{person.name}</h1>
              {person.headline && <p className="mt-1 text-ink-soft">{person.headline}</p>}
            </div>
          </div>
          <div className="my-5 [&_button]:h-11 [&_button]:w-full [&_button]:justify-center [&_button]:rounded-[9px] [&_button]:border-0 [&_button]:bg-[#201e26] [&_button]:text-white [&_button:hover]:bg-[#403b4d]">
            <FollowButton id={id} name={person.name} />
          </div>
          {!!topics.size && (
            <>
              <h2 className="font-mono text-xs font-medium tracking-widest text-ink-soft uppercase">Topics in this view</h2>
              <div className="my-4 flex flex-wrap gap-2">
                {[...topics].slice(0, 4).map(([key, name]) => (
                  <Link
                    key={key}
                    className="rounded-md bg-[#eeece7] px-2.5 py-1 text-sm hover:underline"
                    href={`/topics/${encodeURIComponent(key)}`}
                  >
                    {name}
                  </Link>
                ))}
              </div>
            </>
          )}
          <Link className="text-sm font-medium text-accent hover:underline" href={`/people/${encodeURIComponent(id)}`}>
            Full profile →
          </Link>
        </aside>
        <section className="min-w-0 md:border-l md:border-line md:pl-10">
          <h2 className="text-3xl font-semibold tracking-tight lg:text-[38px]">In their own words</h2>
          <nav
            aria-label="Timeline"
            className="flex flex-wrap gap-4 border-b border-line font-medium text-ink-soft sm:gap-7 sm:text-base"
          >
            {tabs.map(([key, label]) => (
              <Link
                key={key}
                href={key ? `${base}?tab=${key}` : base}
                aria-current={tab === key ? "page" : undefined}
                className={`border-b-2 py-4 ${tab === key ? "border-accent text-accent" : "border-transparent hover:text-ink"}`}
              >
                {label}
              </Link>
            ))}
          </nav>
          {!posts.length && <p className="my-8 text-ink-soft">No {tab ? tab + "s" : "statements"} on record.</p>}
          {posts.map((post) => (
            <article key={post.claim.id} className="relative ml-2 border-b border-line py-6 pl-6 sm:pl-8">
              <span className="absolute top-9 -left-1 size-2.5 rounded-full bg-[#8869c8] ring-4 ring-[#ede6fb]" />
              <div className="flex flex-wrap items-center gap-2">
                <time
                  className="mr-auto font-mono text-xs font-semibold tracking-widest text-accent uppercase"
                  dateTime={post.at}
                >
                  {date.format(new Date(post.at))}
                  {!post.quote && " · Summary"}
                </time>
                <Source post={post} />
                <SaveButton id={post.claim.id} />
              </div>
              <Words post={post} />
            </article>
          ))}
          {page.next_cursor && (
            <Link
              href={`${base}?${new URLSearchParams({ tab, cursor: page.next_cursor })}`}
              className="block py-5 font-medium text-accent hover:underline"
            >
              Earlier statements →
            </Link>
          )}
        </section>
      </div>
    </div>
  );
}
