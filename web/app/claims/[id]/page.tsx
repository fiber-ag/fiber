import Link from "next/link";
import { notFound } from "next/navigation";
import { ClaimCard } from "@/components/ClaimCard";
import { getClaim } from "@/lib/claims";

export const dynamic = "force-dynamic";

/** One claim in full: the feed card plus every verbatim quote behind it, the prediction and its events. */
export default async function ClaimPage({ params }: { params: Promise<{ id: string }> }) {
  const found = await getClaim((await params).id);
  if (!found) notFound();
  return (
    <div className="mx-auto max-w-2xl py-8">
      <Link href="/" className="text-[13px] text-ink-faint hover:text-ink">← Feed</Link>
      <div className="mt-6 rounded-xl border border-line bg-bg p-6">
        <ClaimCard claim={found.claim} detail />
      </div>
    </div>
  );
}
