import Link from "next/link";
import { CompanyList } from "./CompanyList";
import { Portrait } from "@/components/Portrait";
import { listVoices } from "@/lib/claims";
import { readPrefs } from "@/lib/prefs-server";
import { editable } from "@/lib/profile-edit";

export const dynamic = "force-dynamic";

type Params = { tab?: string; q?: string; page?: string };

export default async function PeoplePage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim().slice(0, 100) : "";
  const [entries, prefs] = await Promise.all([listVoices(["person", "org"]), readPrefs()]);
  const named = entries.filter((p) => p.name.toLowerCase().includes(q.toLowerCase()));
  const people = named.filter((p) => p.type === "person");
  const tabs = [
    { id: "", label: "Speakers", entries: people.filter((p) => p.said > 0) },
    { id: "companies", label: "Companies", entries: named.filter((p) => p.type === "org") },
    { id: "following", label: "Following", entries: people.filter((p) => prefs.people.includes(p.id)) },
    { id: "news", label: "Mentioned by others", entries: people.filter((p) => !p.said) },
  ];
  const active = tabs.find((t) => t.id === sp.tab) ?? tabs[0];
  const companies = active.id === "companies";
  const pageSize = companies ? 25 : 30;
  const shown = companies
    ? active.entries.sort((a, b) => b.about - a.about || b.said - a.said || a.name.localeCompare(b.name))
    : active.entries.sort(
        (a, b) => Number(!!b.image) - Number(!!a.image) || b.said - a.said || b.about - a.about || a.name.localeCompare(b.name),
      );
  const pages = Math.ceil(shown.length / pageSize);
  const page = Math.min(pages || 1, Math.max(1, Math.trunc(Number(sp.page)) || 1));
  const visible = shown.slice((page - 1) * pageSize, page * pageSize);
  function href(tab: string, n = 1, query = q) {
    const params = new URLSearchParams();
    if (tab) params.set("tab", tab);
    if (query) params.set("q", query);
    if (n > 1) params.set("page", String(n));
    return params.size ? `/people?${params}` : "/people";
  }
  return (
    <div className="min-h-screen bg-white text-[#171923] [--accent:#4054db]">
      <div className="mx-auto max-w-[1490px] px-4 py-8 sm:px-[4%] sm:py-11">
        <div className="flex flex-wrap items-center gap-4">
          <h1 className="text-[36px] leading-tight font-semibold tracking-tight">People</h1>
          {editable() && (
            <Link href="/profiles" className="text-sm text-accent hover:underline">
              Edit profiles
            </Link>
          )}
          <form action="/people" role="search" className="relative w-full sm:ml-auto sm:w-[290px]">
            {active.id && <input type="hidden" name="tab" value={active.id} />}
            <input
              type="search"
              name="q"
              key={q}
              defaultValue={q}
              placeholder="Filter by name"
              aria-label="Filter by name"
              className="h-10 w-full rounded-lg border border-line pl-3 pr-11 outline-none focus:border-accent"
            />
            <button
              aria-label="Find people or companies"
              className="absolute inset-y-0 right-0 grid w-10 place-items-center text-ink-soft"
            >
              <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="10" cy="10" r="7" />
                <path d="m15 15 6 6" />
              </svg>
            </button>
          </form>
        </div>
        <p className="mt-2 text-base text-ink-soft">
          {companies
            ? "Companies and organizations ranked by mentions."
            : "Explore speakers, their recorded sessions and what they’ve said."}
        </p>
        <nav aria-label="People" className="mt-6 flex flex-wrap gap-x-5 border-b border-line sm:gap-x-8">
          {tabs.map((t) => (
            <Link
              key={t.id}
              href={href(t.id)}
              aria-current={active === t ? "page" : undefined}
              className={`flex items-center gap-2 border-b-2 py-3 text-sm font-medium sm:text-base ${active === t ? "border-accent text-accent" : "border-transparent text-[#686c79] hover:text-ink"}`}
            >
              {t.label}
              <span className="rounded-full bg-[#f2f3f6] px-2 text-xs leading-5 tabular-nums">{t.entries.length}</span>
            </Link>
          ))}
        </nav>
        {companies ? (
          <CompanyList companies={visible} />
        ) : (
          <ul className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-5 lg:grid-cols-4 xl:grid-cols-5">
            {visible.map((person) => {
              const role = person.roles[0];
              return (
                <li key={person.id}>
                  <Link
                    href={`/people/${encodeURIComponent(person.id)}`}
                    prefetch={false}
                    className="group block h-full overflow-hidden rounded-[14px] border border-[#e3e5ec] transition-colors hover:border-accent"
                  >
                    <Portrait person={person} />
                    <div className="p-3 sm:p-4">
                      <h2 className="text-[15px] font-semibold leading-tight tracking-tight group-hover:text-accent sm:text-[17px]">
                        {person.name}
                      </h2>
                      {role?.org && <p className="mt-1.5 line-clamp-2 text-sm text-ink-soft">{role.org}</p>}
                      <p className="mt-1 line-clamp-2 text-[13px] leading-snug text-[#686c79]">
                        {role?.title ||
                          person.headline ||
                          (person.said
                            ? `${person.said} tracked claim${person.said === 1 ? "" : "s"}`
                            : `${person.about} mention${person.about === 1 ? "" : "s"}`)}
                      </p>
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        {!shown.length && (
          <p className="py-8 text-ink-soft">
            {q ? (
              <>
                No matches for “{q}”.{" "}
                <Link href={href(active.id, 1, "")} className="text-accent">
                  Clear filter
                </Link>
              </>
            ) : active.id !== "following" ? (
              "No entries yet."
            ) : (
              <>
                Follow someone from their profile to see them here.{" "}
                <Link href="/people" className="text-accent">
                  Browse speakers →
                </Link>
              </>
            )}
          </p>
        )}
        {pages > 1 && (
          <nav aria-label="People pages" className="mt-7 flex items-center gap-4 text-sm font-medium text-accent">
            {page > 1 && <Link href={href(active.id, page - 1)}>← Previous</Link>}
            <span className="text-ink-soft">
              Page {page} of {pages}
            </span>
            {page < pages && (
              <Link className="ml-auto" href={href(active.id, page + 1)}>
                Next →
              </Link>
            )}
          </nav>
        )}
      </div>
    </div>
  );
}
