import Link from "next/link";
import { Empty, Page, PageTitle } from "@/components/Page";
import { PersonPost } from "@/components/PersonPost";
import { claimsByIds } from "@/lib/claims";
import { readPrefs } from "@/lib/prefs-server";

export const dynamic = "force-dynamic";

/** Saved: the claims and talk clips this reader bookmarked, newest said first. */
export default async function SavedPage() {
  const prefs = await readPrefs();
  const saved = await claimsByIds(prefs.saved);
  return (
    <Page>
      <PageTitle>Saved</PageTitle>
      <p className="mt-2 mb-5 text-[15px] text-ink-soft">
        {saved.length ? `${saved.length} saved, kept in this browser.` : "Bookmarks are kept in this browser."}
      </p>
      {saved.length ? (
        <div className="max-w-[960px] divide-y divide-line rounded-xl border border-line bg-bg">
          {saved.map((c) => (
            <PersonPost key={c.id} claim={c} />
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
