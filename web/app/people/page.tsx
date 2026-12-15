import Link from "next/link";
import { Directory } from "./Directory";
import { PeopleFilter } from "./PeopleFilter";
import { listVoices } from "@/lib/claims";
import { editable } from "@/lib/profile-edit";

export const dynamic = "force-dynamic";

type Params = { tab?: string; q?: string };

export default async function PeoplePage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim().slice(0, 100) : "";
  const entries = await listVoices(["person", "org"]);
  const named = entries.filter((p) => p.name.toLowerCase().includes(q.toLowerCase()));
  const people = named.filter((p) => p.type === "person");
  const tabs = [
    { id: "", label: "People", entries: people },
    { id: "companies", label: "Companies", entries: named.filter((p) => p.type === "org") },
  ];
  const active = tabs.find((t) => t.id === sp.tab) ?? tabs[0];
  const companies = active.id === "companies";
  const shown = companies
    ? active.entries.sort((a, b) => b.about - a.about || b.said - a.said || a.name.localeCompare(b.name))
    : active.entries.sort(
        (a, b) => Number(!!b.image) - Number(!!a.image) || b.said - a.said || b.about - a.about || a.name.localeCompare(b.name),
      );
  function href(tab: string, query = q) {
    const params = new URLSearchParams();
    if (tab) params.set("tab", tab);
    if (query) params.set("q", query);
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
          <PeopleFilter q={q} tab={active.id} />
        </div>
        <p className="mt-2 text-base text-ink-soft">
          {companies
            ? "Companies and organizations ranked by mentions."
            : "Explore people, what they’ve said and where they’re mentioned."}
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
        <Directory
          key={href(active.id)}
          companies={companies}
          entries={shown.map(({ id, name, image, about, said, roles, headline, latest }) => ({
            id, name, image, about, said,
            roles: companies ? [] : roles.slice(0, 1),
            headline: companies ? null : headline,
            latest: companies ? latest : "",
          }))}
        />
        {!shown.length && (
          <p className="py-8 text-ink-soft">
            {q ? (
              <>
                No matches for “{q}”.{" "}
                <Link href={href(active.id, "")} className="text-accent">
                  Clear filter
                </Link>
              </>
            ) : "No entries yet."}
          </p>
        )}
      </div>
    </div>
  );
}
