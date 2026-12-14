"use client";

import Link from "next/link";
import { useState } from "react";
import { ScrollTrigger } from "@/components/InfiniteList";
import { Portrait } from "@/components/Portrait";
import type { Voice } from "@/lib/claims";
import { CompanyList } from "./CompanyList";

type Entry = Pick<Voice, "id" | "name" | "image" | "said" | "about" | "latest" | "headline" | "roles">;

export function Directory({ entries, companies }: { entries: Entry[]; companies: boolean }) {
  const step = companies ? 25 : 30;
  const [count, setCount] = useState(step);
  const visible = entries.slice(0, count);
  return (
    <>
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
      {count < entries.length && <ScrollTrigger onVisible={() => setCount(count + step)} />}
    </>
  );
}
