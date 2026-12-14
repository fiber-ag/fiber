import Link from "next/link";
import { Source, Speaker, Words } from "@/components/VoicePost";
import { compareHref, comparisons } from "@/lib/voices";

export const dynamic = "force-dynamic";

export default async function ComparePage({ searchParams }: { searchParams: Promise<{ topic?: string }> }) {
  const { topic } = await searchParams;
  const pairs = await comparisons();
  const pair = topic ? pairs.find((p) => p.topic.id === topic) : pairs[0];
  return (
    <div className="min-h-screen bg-white text-[#171923] [--ink:#171923] [--accent:#4054db]">
      <div className="mx-auto max-w-[1232px] px-5 py-9 sm:px-10">
        <nav aria-label="Compare markets" className="flex flex-wrap gap-x-6 gap-y-3 font-mono text-sm tracking-wide uppercase">
          {pairs.map((p) => (
            <Link
              key={p.topic.id}
              href={compareHref(p.topic.id)}
              aria-current={pair === p ? "page" : undefined}
              className={pair === p ? "text-accent underline underline-offset-8" : "text-[#686c79] hover:underline"}
            >
              {p.topic.name}
            </Link>
          ))}
        </nav>
        {pair ? (
          <>
            <h1 className="mt-7 mb-8 text-4xl font-semibold tracking-tight sm:text-[46px]">What’s next for {pair.topic.name}?</h1>
            <div className="grid gap-5 md:grid-cols-2">
              {[pair.bullish, pair.bearish].map((post) => (
                <article
                  key={post.claim.id}
                  className={`flex min-w-0 flex-col rounded-[18px] border p-6 sm:p-8 ${post === pair.bullish ? "border-[#cce6dc] bg-[#f1faf6]" : "border-[#f1d6d1] bg-[#fff6f4]"}`}
                >
                  <Speaker post={post} />
                  <div className="my-3 flex-1">
                    <Words post={post} />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-black/10 pt-5">
                    <span
                      className={`font-mono text-sm font-semibold tracking-widest uppercase ${post === pair.bullish ? "text-emerald-800" : "text-red-800"}`}
                    >
                      {post === pair.bullish ? "↗ Bullish" : "↘ Bearish"}
                    </span>
                    <Source post={post} />
                  </div>
                </article>
              ))}
            </div>
            <h2 className="mt-9 mb-3 text-xl font-semibold">Context</h2>
            <div className="grid gap-6 border-t border-black/10 py-5 text-base leading-relaxed text-ink-soft md:grid-cols-2">
              {[pair.bullish, pair.bearish].map((post) => (
                <Link key={post.claim.id} className="hover:underline" href={`/claims/${post.claim.id}`}>
                  {post.quote ? post.claim.statement : `Read the evidence for ${post.person.name}’s view →`}
                </Link>
              ))}
            </div>
            <Link
              className="text-accent hover:underline"
              href={`/topics/${encodeURIComponent(pair.topic.id)}?tab=compare&days=0`}
            >
              More views on {pair.topic.name} →
            </Link>
          </>
        ) : (
          <div className="py-10">
            No opposing views available.{" "}
            <Link href="/" className="text-accent">
              Browse voices →
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
