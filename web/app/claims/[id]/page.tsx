import Link from "next/link";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { VoiceRow } from "@/components/VoicePost";
import { claimsByIds, getClaim, listClaims, type ClaimView } from "@/lib/claims";
import { pool } from "@/lib/db";
import { voiceDetail, voicePost } from "@/lib/voices";
import { MarketContext, VoiceDetail } from "./VoiceDetail";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ story?: string | string[] }>;
};

const loadClaim = cache((id: string) => getClaim(id));

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const found = await loadClaim((await params).id);
  if (!found) return { title: "Voice · Fiber" };
  const { claim } = found;
  const { quote } = voiceDetail(claim);
  const title = quote ? `${claim.speakers[0].name} · ${quote.slice(0, 90)} · Fiber` : `${claim.statement.slice(0, 100)} · Fiber`;
  const description = claim.statement.slice(0, 200);
  return {
    title,
    description,
    openGraph: { title, description, type: "article" },
    twitter: { card: "summary", title, description },
  };
}

async function otherVoices(claim: ClaimView, story?: string) {
  const topic = claim.entities.find(e => e.id === claim.stance?.entity_id) ?? claim.entities.find(e => e.type !== "person");
  const speakers = claim.speakers.map(s => s.entity_id);
  const query = async (filter: { story: string } | { entity: string }) => {
    const page = await listClaims({ ...filter, latestByPerson: true, excludeSpeaker: speakers[0] ?? undefined, kind: "opinion", limit: 6 });
    return page.claims.flatMap(c => {
      const post = voicePost(c);
      return post && c.id !== claim.id && !speakers.includes(post.person.id) ? [{ ...post, quote: undefined }] : [];
    }).slice(0, 3);
  };
  if (story) {
    const posts = await query({ story });
    if (posts.length) return { posts, title: "Other voices in this story", href: `/stories/${story}` };
  }
  if (!topic) return null;
  return { posts: await query({ entity: topic.id }), title: `Other voices on ${topic.name}`, href: `/?topic=${encodeURIComponent(topic.id)}` };
}

export default async function ClaimPage({ params, searchParams }: Props) {
  const found = await loadClaim((await params).id);
  if (!found) notFound();
  const { claim } = found;
  const { story } = await searchParams;
  const { rows } = await pool.query<{ id: string; title: string; headline: string | null }>(
    `select s.id::text, s.title,
       (select body->>'headline' from story_briefs where story_id = s.id order by version desc limit 1) as headline
     from edges e join stories s on s.id::text = e.dst_id
     where e.rel = 'in_story' and e.src_kind = 'claim' and e.dst_kind = 'story'
       and e.src_id = $1 and e.retracted_at is null and s.status <> 'merged'
     order by (e.dst_id = $2) desc, e.id desc limit 1`,
    [claim.id, typeof story === "string" ? story : null],
  );
  const parent = rows[0];
  const [related, responses] = await Promise.all([
    otherVoices(claim, parent?.id),
    claimsByIds([...claim.attacked_by, ...claim.supported_by]),
  ]);
  const hasContext = parent || claim.moves.length || responses.length;
  return (
    <div className="mx-auto max-w-[1180px] px-5 pt-7 pb-20 sm:px-10">
      <Link href="/" className="text-sm font-medium text-accent hover:underline">← Voices</Link>
      {claim.status === "retracted" && (
        <p role="status" className="mt-5 rounded-lg border border-warn/40 bg-warn/10 px-4 py-3 text-sm text-warn">
          Retracted. Fiber keeps this statement for historical context.
        </p>
      )}
      <div className={`mt-7 grid gap-x-12 gap-y-8 ${hasContext ? "lg:grid-cols-[minmax(0,1fr)_345px] lg:grid-rows-[auto_1fr]" : "max-w-3xl"}`}>
        <VoiceDetail claim={claim} />
        {!!hasContext && (
          <aside className="min-w-0 space-y-7 wrap-anywhere lg:col-start-2 lg:row-span-2 lg:row-start-1">
            {parent && (
              <section className="rounded-[16px] bg-accent-chip p-5">
                <h2 className="text-sm font-semibold text-accent">Story context</h2>
                <Link href={`/stories/${parent.id}`} className="mt-2 block text-xl leading-snug font-semibold tracking-tight hover:underline">{parent.title}</Link>
                {parent.headline && <p className="mt-2 text-sm leading-relaxed text-ink-soft">{parent.headline}</p>}
                <Link href={`/stories/${parent.id}`} className="mt-4 inline-block text-sm font-medium text-accent">Read the story →</Link>
              </section>
            )}
            {!!responses.length && (
              <section>
                <h2 className="text-lg font-semibold">Related arguments</h2>
                {responses.map(c => (
                  <Link key={c.id} href={`/claims/${c.id}`} className="block border-b border-line py-3 text-sm hover:underline">
                    <span className="mb-1 block text-xs font-medium text-ink-soft">{claim.attacked_by.includes(c.id) ? "Challenges" : "Supports"} this claim</span>
                    {c.statement}
                  </Link>
                ))}
              </section>
            )}
            <MarketContext claim={claim} />
          </aside>
        )}
        {related && related.posts.length > 0 && (
          <section className="min-w-0">
            <div className="flex items-baseline justify-between gap-3 border-b border-line pb-3">
              <h2 className="text-xl font-semibold tracking-tight">{related.title}</h2>
              <Link className="shrink-0 text-sm text-accent" href={related.href}>See all →</Link>
            </div>
            {related.posts.map(post => <VoiceRow key={post.claim.id} post={post} />)}
          </section>
        )}
      </div>
    </div>
  );
}
