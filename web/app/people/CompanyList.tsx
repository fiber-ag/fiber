import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import type { Voice } from "@/lib/claims";

export function CompanyList({ companies }: { companies: Pick<Voice, "id" | "name" | "image" | "about" | "latest">[] }) {
  return (
    <ul className="divide-y divide-line">
      {companies.map((c) => (
        <li key={c.id}>
          <Link className="group flex gap-4 py-5" href={`/companies/${encodeURIComponent(c.id)}`}>
            <Avatar name={c.name} image={c.image} person={false} className="size-11 text-sm" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <h2 className="text-lg font-semibold group-hover:underline">{c.name}</h2>
                <span className="text-sm text-ink-soft">
                  {c.about} {c.about === 1 ? "mention" : "mentions"}
                </span>
              </div>
              <p className="mt-1 max-w-[900px] line-clamp-2 text-ink-soft">{c.latest}</p>
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}
