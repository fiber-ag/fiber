import { redirect } from "next/navigation";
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
  if (sp.tab === "companies") redirect(`/solana?view=companies${q ? "&q=" + encodeURIComponent(q) : ""}`);
  const shown = (await listVoices(["person"]))
    .filter(p => p.name.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => Number(!!b.image) - Number(!!a.image) || b.said - a.said || b.about - a.about || a.name.localeCompare(b.name));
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
          <PeopleFilter q={q} />
        </div>
        <p className="mt-2 text-base text-ink-soft">Explore people, what they’ve said and where they’re mentioned.</p>
        <Directory
          key={q}
          entries={shown.map(({ id, name, image, about, said, roles, headline }) => ({
            id, name, image, about, said, roles: roles.slice(0, 1), headline,
          }))}
        />
        {!shown.length && (
          <p className="py-8 text-ink-soft">
            {q ? (
              <>
                No matches for “{q}”.{" "}
                <Link href="/people" className="text-accent">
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
