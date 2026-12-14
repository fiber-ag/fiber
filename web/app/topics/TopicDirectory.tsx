import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import { TrackButton } from "@/components/Prefs";
import { listTopics } from "@/lib/people";
import { readPrefs } from "@/lib/prefs-server";

const pageSize = 20;

export async function TopicDirectory({ query, page, following }: { query: string; page: number; following: boolean }) {
  const ids = following ? (await readPrefs()).topics : undefined;
  const topics = await listTopics({ q: query, ids, limit: pageSize + 1, offset: (page - 1) * pageSize });
  function href(n: number, q = query) {
    const params = new URLSearchParams();
    if (following) params.set("list", "tracked");
    if (q) params.set("q", q);
    if (n > 1) params.set("page", String(n));
    return params.size ? `/topics?${params}` : "/topics";
  }
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 pb-5">
        <p className="text-ink-soft">Ranked by the number of people who’ve spoken about each topic.</p>
        <form action="/topics" role="search" className="relative w-full sm:w-72">
          {following && <input type="hidden" name="list" value="tracked" />}
          <input
            type="search"
            name="q"
            defaultValue={query}
            key={query}
            aria-label="Filter topics"
            placeholder="Filter topics"
            className="h-10 w-full rounded-lg border border-line pl-3 pr-11 outline-none focus:border-accent"
          />
          <button className="absolute inset-y-0 right-0 grid w-10 place-items-center text-ink-soft" aria-label="Find topics">
            <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="10" cy="10" r="7" />
              <path d="m15 15 6 6" />
            </svg>
          </button>
        </form>
      </div>
      <ul className="divide-y divide-line border-y border-line">
        {topics.slice(0, pageSize).map((t) => (
          <li
            key={t.id}
            className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-3 py-5 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]"
          >
            <Link
              href={`/topics/${encodeURIComponent(t.id)}?days=0`}
              prefetch={false}
              className="group flex min-w-0 items-center gap-3"
            >
              <Avatar
                name={t.name}
                image={t.image}
                person={false}
                fallback={t.type === "topic" ? "#" : undefined}
                className="size-11 text-base"
              />
              <div className="min-w-0">
                <h2 className="text-lg font-semibold leading-tight tracking-tight wrap-anywhere group-hover:text-accent">
                  {t.name}
                  {t.type !== "topic" && (
                    <span className="ml-1 text-xs font-normal tracking-normal text-[#686c79]">
                      {" "}{t.type === "asset" ? "Asset" : "Organization"}
                    </span>
                  )}
                </h2>
                <p className="mt-1 text-sm text-[#686c79]">
                  {t.people} {t.people === 1 ? "speaker" : "speakers"} · {t.claims} {t.claims === 1 ? "claim" : "claims"}
                </p>
              </div>
            </Link>
            <div className="col-span-2 row-start-2 flex min-w-0 items-center gap-4 md:col-span-1 md:col-start-2 md:row-start-1">
              <div className="flex shrink-0 -space-x-2">
                {t.voices.map((v) => (
                  <Link
                    key={v.id}
                    href={`/people/${encodeURIComponent(v.id)}`}
                    title={v.name}
                    aria-label={v.name}
                    prefetch={false}
                    className="shrink-0 rounded-full ring-2 ring-white hover:z-10"
                  >
                    <Avatar {...v} className="size-8 text-[11px]" />
                  </Link>
                ))}
              </div>
              <Link
                href={`/topics/${encodeURIComponent(t.id)}?days=0`}
                prefetch={false}
                className="line-clamp-2 text-sm text-ink-soft hover:text-accent"
              >
                {t.voices.map((v) => v.name).join(", ")}
                {t.people > t.voices.length && ` and ${t.people - t.voices.length} more`}
              </Link>
            </div>
            <div className="col-start-2 row-start-1 md:col-start-3">
              <TrackButton id={t.id} name={t.name} compact />
            </div>
          </li>
        ))}
      </ul>
      {!topics.length && (
        <p className="py-8 text-ink-soft">
          {query ? (
            <>
              No topics match “{query}”.{" "}
              <Link className="text-accent" href={href(1, "")}>
                Clear filter
              </Link>
            </>
          ) : (
            <>
              {following ? "No followed topics to show." : "No more topics."}{" "}
              <Link className="text-accent" href="/topics">
                Explore topics →
              </Link>
            </>
          )}
        </p>
      )}
      {(page > 1 || topics.length > pageSize) && (
        <nav aria-label="Topic pages" className="mt-6 flex items-center gap-4 text-sm font-medium text-accent">
          {page > 1 && <Link href={href(page - 1)}>← Previous</Link>}
          <span className="text-ink-soft">Page {page}</span>
          {topics.length > pageSize && (
            <Link className="ml-auto" href={href(page + 1)}>
              Next →
            </Link>
          )}
        </nav>
      )}
    </>
  );
}
