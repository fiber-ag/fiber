import Link from "next/link";
import { Empty, Page, PageTitle } from "@/components/Page";
import { PersonPost } from "@/components/PersonPost";
import { claimsByIds } from "@/lib/claims";
import { topicsOf } from "@/lib/posts";
import { readPrefs } from "@/lib/prefs-server";

export const dynamic = "force-dynamic";

/** Saved: the claims and talk clips this reader bookmarked, newest said first. */
export default async function SavedPage() {
  const prefs = await readPrefs();
  const saved = await claimsByIds(prefs.saved);
  const byTopic = Map.groupBy(saved, c => topicsOf(c)[0]?.id ?? null);
  const grouped = saved.length >= 6 && byTopic.size > 1 && byTopic.size < saved.length;
  return (
    <Page>
      <PageTitle>Saved</PageTitle>
      <p className="mt-2 mb-5 text-[15px] text-ink-soft">
        {saved.length ? `${saved.length} saved, kept in this browser.` : "Bookmarks are kept in this browser."}
      </p>
      {saved.length ? (
        <div className="max-w-[960px] space-y-5">
          {(grouped ? [...byTopic.values()] : [saved]).map(items => (
            <section key={items[0].id}>
              {grouped && <h2 className="mb-2 font-medium">{topicsOf(items[0])[0]?.name ?? "Other bookmarks"}</h2>}
              <div className="divide-y divide-line rounded-xl border border-line bg-bg">
                {items.map(c => <PersonPost key={c.id} claim={c} saved />)}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <Empty className="max-w-[960px]">
          Nothing saved yet. Tap the bookmark on a post or a talk quote to keep it here.{" "}
          <Link href="/talks" className="font-medium text-accent hover:underline">Browse talks</Link>
        </Empty>
      )}
    </Page>
  );
}
