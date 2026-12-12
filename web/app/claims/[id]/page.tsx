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
      <Link href="/following" className="text-[13px] text-ink-faint hover:text-ink">← Feed</Link>
      {found.claim.status === "retracted" && (
        <p role="status" className="mt-6 rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-[13px] text-warn">
          Retracted. Fiber re-read the source and no longer files this claim; it is kept here as history.
        </p>
      )}
      <div className="mt-6 rounded-xl border border-line bg-bg p-6">
        <ClaimCard claim={found.claim} detail />
      </div>
    </div>
  );
}
