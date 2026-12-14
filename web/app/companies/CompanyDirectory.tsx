import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import { listVoices } from "@/lib/claims";

const PAGE_SIZE = 25;

export async function CompanyDirectory({ query, page }: { query: string; page: number }) {
  const companies = (await listVoices(["org"]))
    .filter((company) => company.name.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => b.about - a.about || b.said - a.said || a.name.localeCompare(b.name));
  const pages = Math.ceil(companies.length / PAGE_SIZE);
  const current = Number.isInteger(page) && page >= 1 && page <= pages ? page : 1;
  const start = (current - 1) * PAGE_SIZE;
  const href = (n: number) => `/companies?${new URLSearchParams({ ...(query && { q: query }), page: String(n) })}`;

  return (
    <div className="min-h-screen bg-white text-[#171923] [--accent:#4054db]">
      <div className="mx-auto max-w-[1000px] px-5 py-8 sm:px-10">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-[38px] leading-tight font-semibold tracking-tight">Company</h1>
          <form action="/companies" role="search" className="w-full sm:w-[300px]">
            <input type="search" name="q" key={query} defaultValue={query} placeholder="Filter companies" aria-label="Filter companies"
              className="h-9 w-full rounded-lg border border-line px-3 text-base outline-none focus:border-accent sm:text-sm" />
          </form>
        </div>
        <p className="mt-4 border-b border-line pb-4 text-ink-soft">Companies and organizations by mentions</p>
        <ul className="divide-y divide-line">
          {companies.slice(start, start + PAGE_SIZE).map(c => (
            <li key={c.id}>
              <Link className="group flex gap-4 py-5" href={`/companies/${encodeURIComponent(c.id)}`}>
                <Avatar name={c.name} image={c.image} person={false} className="size-11 text-sm" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <h2 className="text-lg font-semibold group-hover:underline">{c.name}</h2>
                    <span className="text-sm text-ink-soft">{c.about} {c.about === 1 ? "mention" : "mentions"}</span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-ink-soft">{c.latest}</p>
                </div>
              </Link>
            </li>
          ))}
        </ul>
        {!companies.length && <p className="py-8">No matching companies. <Link className="text-accent" href="/companies">Clear filter</Link></p>}
        {pages > 1 && <nav aria-label="Company pages" className="flex gap-6 border-t border-line py-5 font-medium text-accent">
          {current > 1 && <Link href={href(current-1)}>← Previous</Link>}
          {current < pages && <Link className="ml-auto" href={href(current+1)}>Next →</Link>}
        </nav>}
      </div>
    </div>
  );
}
