import Link from "next/link";
import { editable } from "@/lib/profile-edit";
import { Avatar } from "@/components/Avatar";
import { ProfilePinForm } from "@/components/ProfilePinForm";
import { listVoices } from "@/lib/claims";
import { entityHref } from "@/lib/format";

export const dynamic = "force-dynamic";

const SOURCE: Record<string, string> = { wikipedia: "Wikipedia", stream: "From the stream", manual: "Pinned", coingecko: "CoinGecko" };

/** Every person with claims, missing photos first, each with a form to pin a photo, headline and link by hand. */
export default async function ProfilesPage() {
  const people = (await listVoices(["person"])).sort((a, b) => Number(!!a.image) - Number(!!b.image) || b.said + b.about - (a.said + a.about));
  const missing = people.filter((p) => !p.image).length;
  const open = editable();

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <div>
        <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">Profiles</h1>
        <p className="mt-1 text-[13px] text-ink-soft">
          {missing} of {people.length} people have no photo. Paste a photo link, a headline and a profile link; Fiber downloads the photo
          once, keeps it with the app and never lets enrichment overwrite it. Every pin is a revision you can undo.
        </p>
        {!open && <p className="mt-2 text-[13px] font-medium text-bear">Editing works only in local development.</p>}
      </div>
      <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-bg">
        {people.map((p) => {
          const role = p.roles[0];
          const line = role ? `${role.title}${role.org ? ` · ${role.org}` : ""}` : p.headline;
          const search = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent([p.name, role?.org ?? p.headline ?? ""].join(" ").trim())}`;
          // Bloomberg author pages refuse scripts, so this is a search the person opens in their own browser.
          const bloomberg = `https://www.google.com/search?q=${encodeURIComponent(`site:bloomberg.com/authors "${p.name}"`)}`;
          return (
            <li key={p.id} className="px-4 py-3">
              <div className="flex items-center gap-3">
                <Avatar name={p.name} image={p.image} className="size-11 text-[14px]" />
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 text-[15px] font-semibold text-ink">
                    <Link href={entityHref({ id: p.id, type: "person" })} className="truncate hover:underline">
                      {p.name}
                    </Link>
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${p.profileSource === "manual" ? "bg-bull/10 text-bull" : "bg-sunk text-ink-faint"}`}>
                      {p.profileSource ? SOURCE[p.profileSource] ?? p.profileSource : "No profile"}
                    </span>
                  </p>
                  <p className="truncate text-[13px] text-ink-faint">{line ?? "No role known"} · {p.said} said · {p.about} about</p>
                </div>
                <span className="flex shrink-0 flex-col items-end gap-0.5 text-[12px]">
                  <a href={search} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                    Find on LinkedIn ↗
                  </a>
                  <a href={bloomberg} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                    Find on Bloomberg ↗
                  </a>
                </span>
              </div>
              {open && <ProfilePinForm id={p.id} headline={p.headline} url={p.profileSource === "manual" ? p.profileUrl : null} />}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
