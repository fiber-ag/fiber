import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import { Box, Menu, Page, withParam } from "@/components/Page";
import { TrackButton } from "@/components/Prefs";
import { TopicsNav } from "@/components/TopicsNav";
import { ENTITY_TYPE_LABEL } from "@/lib/format";
import { listTopics, type Topic } from "@/lib/people";
import { parseDays, WINDOWS } from "@/lib/posts";
import { readPrefs } from "@/lib/prefs-server";
import type { EntityType } from "@/lib/types";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;
const one = (sp: Params, k: string) => (Array.isArray(sp[k]) ? sp[k][0] : sp[k]) ?? null;

function TopicCard({ t }: { t: Topic }) {
  return (
    <Box className="flex flex-col p-[22px]">
      <div className="flex items-start gap-3">
        <Link href={`/topics/${encodeURIComponent(t.id)}`} className="group min-w-0 flex-1">
          <p className="font-mono text-[12px] tracking-[0.06em] text-ink-soft uppercase">{ENTITY_TYPE_LABEL[t.type as EntityType] ?? t.type}</p>
          <h3 className="mt-1.5 truncate text-[20px] font-semibold tracking-[-0.03em] text-ink group-hover:underline">{t.name}</h3>
        </Link>
        <TrackButton id={t.id} name={t.name} />
      </div>
      <div className="mt-auto flex items-center gap-3 pt-5">
        <span className="flex">
          {t.voices.map((v) => (
            <Avatar key={v.id} name={v.name} image={v.image} className="-mr-2.5 size-8 border-2 border-bg text-[10px]" />
          ))}
        </span>
        <p className="ml-2 min-w-0 truncate text-[14.5px] text-ink-soft">
          {t.people} {t.people === 1 ? "person" : "people"} · {t.claims} claim{t.claims === 1 ? "" : "s"}
        </p>
      </div>
    </Box>
  );
}

/** Topics, Discover: the ones this reader tracks, then what people are discussing, searchable by name. */
export default async function TopicsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  const q = one(sp, "q")?.trim().slice(0, 100) || null;
  const days = parseDays(one(sp, "days"));
  const prefs = await readPrefs();
  const [tracked, discover] = await Promise.all([
    prefs.topics.length ? listTopics({ ids: prefs.topics, limit: 50 }) : [],
    listTopics({ q, days, limit: 30 }),
  ]);
  const here = { q, days: days === 30 ? null : String(days) };
  const fresh = discover.filter((t) => !prefs.topics.includes(t.id));

  return (
    <Page>
      <TopicsNav on="discover" />
      <p className="max-w-[640px] text-[17px] leading-relaxed text-ink-soft">
        Track a coin, a company or a theme to see who is talking about it and how their views compare.
      </p>

      {tracked.length > 0 && !q && (
        <section className="mt-8">
          <h2 className="mb-4 text-[21px] font-semibold tracking-[-0.03em] text-ink">Tracking</h2>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {tracked.map((t) => (
              <TopicCard key={t.id} t={t} />
            ))}
          </div>
        </section>
      )}

      <section className="mt-10">
        <div className="mb-4 flex flex-wrap items-center gap-4">
          <h2 className="text-[21px] font-semibold tracking-[-0.03em] text-ink">{q ? `Topics matching “${q}”` : "Discover"}</h2>
          <form action="/topics" role="search" className="relative ml-auto w-full sm:w-[340px]">
            {here.days && <input type="hidden" name="days" value={here.days} />}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" className="pointer-events-none absolute top-1/2 left-4 size-[18px] -translate-y-1/2 text-ink-soft" aria-hidden>
              <path d="M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0" />
            </svg>
            <input
              type="search"
              name="q"
              defaultValue={q ?? ""}
              placeholder="Find a topic"
              aria-label="Find a topic"
              className="h-11 w-full rounded-[10px] border border-line bg-bg pr-4 pl-11 text-[16px] text-ink placeholder:text-ink-soft focus:border-ink-faint focus:outline-none"
            />
          </form>
          <Menu label="Window" items={WINDOWS.map((w) => ({ href: withParam("/topics", here, "days", w.days === 30 ? null : String(w.days)), label: w.label, on: w.days === days }))} />
        </div>
        {fresh.length ? (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {fresh.map((t) => (
              <TopicCard key={t.id} t={t} />
            ))}
          </div>
        ) : (
          <p className="rounded-[16px] border border-line bg-bg px-6 py-14 text-center text-[16px] text-ink-soft">
            No topic {q ? `matches “${q}”` : "has people talking about it"} in this window.{" "}
            {days !== 0 && (
              <Link href={withParam("/topics", here, "days", "0")} className="font-medium text-accent hover:underline">Search all time</Link>
            )}
          </p>
        )}
      </section>
    </Page>
  );
}
