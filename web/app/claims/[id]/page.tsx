import Link from "next/link";
import { notFound } from "next/navigation";
import { ClaimCard } from "@/components/ClaimCard";
import { Page } from "@/components/Page";
import { getClaim } from "@/lib/claims";
import { pool } from "@/lib/db";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ story?: string | string[] }>;
};

export default async function ClaimPage({ params, searchParams }: Props) {
  const found = await getClaim((await params).id);
  if (!found) notFound();
  const { claim } = found;
  const { story } = await searchParams;
  const { rows } = await pool.query<{ id: string; title: string }>(
    `select s.id::text, s.title from edges e join stories s on s.id::text = e.dst_id
     where e.rel = 'in_story' and e.src_kind = 'claim' and e.dst_kind = 'story'
       and e.src_id = $1 and e.retracted_at is null and s.status <> 'merged'
     order by (e.dst_id = $2) desc, e.id desc limit 1`,
    [claim.id, typeof story === "string" ? story : null],
  );
  const parent = rows[0];
  return (
    <Page>
      <div className="mx-auto max-w-2xl">
        <nav aria-label="Back to discussion" className="flex flex-wrap gap-2 text-sm text-accent">
          <Link href="/topics" className="hover:underline">← Topics</Link>
          <span aria-hidden>/</span>
          <Link href={parent ? `/stories/${parent.id}` : "/following"} className="min-w-0 flex-1 hover:underline">{parent?.title ?? "Feed"}</Link>
        </nav>
        {claim.status === "retracted" && (
          <p role="status" className="mt-5 rounded-lg border border-warn/40 bg-warn/10 px-4 py-3 text-sm text-warn">
            Retracted. Fiber keeps this statement for historical context.
          </p>
        )}
        <div className="mt-4 rounded-xl border border-line bg-bg p-4 [overflow-wrap:anywhere] sm:p-6">
          <ClaimCard claim={claim} detail />
        </div>
      </div>
    </Page>
  );
}
