import Link from "next/link";
import { PageTitle } from "@/components/Page";

export default function MissingStory() {
  return (
    <div className="mx-auto max-w-xl px-5 py-14">
      <PageTitle>Story unavailable</PageTitle>
      <p className="mt-3 text-ink-soft">This link may be out of date. Try searching for the people or topic you remember.</p>
      <div className="mt-5 flex flex-wrap gap-5 text-sm font-medium text-accent">
        <Link href="/search" className="hover:underline">Search Fiber →</Link>
        <Link href="/topics" className="hover:underline">Back to stories</Link>
      </div>
    </div>
  );
}
