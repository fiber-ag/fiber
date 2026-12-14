import Link from "next/link";
import { Page, PageTitle } from "@/components/Page";

export default function MissingStory() {
  return (
    <Page>
      <div className="mx-auto max-w-xl py-14">
        <PageTitle>Story unavailable</PageTitle>
        <p className="mt-3 text-ink-soft">This link may be out of date. Try searching for the people or topic you remember.</p>
        <div className="mt-5 flex flex-wrap gap-5 text-sm font-medium text-accent">
          <Link href="/search" className="hover:underline">Search Fiber →</Link>
          <Link href="/topics?list=trending" className="hover:underline">Back to trending stories</Link>
        </div>
      </div>
    </Page>
  );
}
