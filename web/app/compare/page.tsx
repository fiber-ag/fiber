import Link from "next/link";
import { Rope, SIDES, SIDE_ORDER } from "@/components/StanceSplit";
import { Source, Speaker, Words } from "@/components/VoicePost";
import { byArgument, compareHref, debateBody, listDebates, type VoicePost } from "@/lib/voices";

export const dynamic = "force-dynamic";

const face = ({ claim, person, quote }: VoicePost) => ({
  id: claim.id, name: person.name, image: person.image, headline: person.headline ?? null, excerpt: quote ? `“${quote}”` : claim.statement,
});

function Claim({ post }: { post: VoicePost }) {
  return (
    <article className="border-t border-black/10 py-5">
      <Speaker post={post} compact />
      <Words post={post} compact />
      <div className="flex justify-end">
        <Source post={post} />
      </div>
    </article>
  );
}

export default async function ComparePage({ searchParams }: { searchParams: Promise<{ topic?: string }> }) {
  const { topic } = await searchParams;
  // ponytail: 40 voices a side is past today's busiest topic (23). Page each side if one outgrows it.
  const debates = await listDebates(40);
  const debate = topic ? debates.find((d) => d.topic.id === topic) : debates[0];
  const body = debate && await debateBody(debate.topic.id);
  const rows = debate && body ? byArgument(debate, body) : null;
  return (
    <div className="min-h-screen bg-white text-[#171923] [--ink:#171923] [--accent:#4054db]">
      <div className="mx-auto max-w-[1232px] px-5 py-9 sm:px-10">
        <nav aria-label="Compare markets" className="flex flex-wrap gap-x-6 gap-y-3 font-mono text-sm tracking-wide uppercase">
          {debates.map((d) => (
            <Link
              key={d.topic.id}
              href={compareHref(d.topic.id)}
              aria-current={debate === d ? "page" : undefined}
              className={debate === d ? "text-accent underline underline-offset-8" : "text-[#686c79] hover:underline"}
            >
              {d.topic.name}
            </Link>
          ))}
        </nav>
        {debate ? (
          <>
            <h1 className="mt-7 mb-6 text-4xl font-semibold tracking-tight sm:text-[46px]">What’s next for {debate.topic.name}?</h1>
            <Rope counts={debate.counts} anchors={!rows} faces={{
              bullish: debate.bullish.map(face), bearish: debate.bearish.map(face),
            }} />
            {rows ? rows.map((row) => (
              <section key={row.title} aria-label={row.title} className="mt-5 rounded-[18px] border border-line p-5 sm:p-6">
                <h2 className="mb-4 text-center text-xl font-semibold tracking-tight">{row.title}</h2>
                <Rope small counts={{ bullish: row.bullish.length, bearish: row.bearish.length }}
                  faces={{ bullish: row.bullish.map(face), bearish: row.bearish.map(face) }} />
                <div className="mt-5 grid items-start gap-4 md:grid-cols-2">
                  {SIDE_ORDER.map((side) => {
                    const [lead, ...rest] = row[side];
                    return (
                      <div key={side} className={`min-w-0 rounded-2xl border px-5 ${lead ? SIDES[side].panel : "border-line bg-surface"}`}>
                        <h3 className={`py-4 font-mono text-[13px] font-semibold tracking-wider uppercase ${lead ? SIDES[side].text : "text-ink-faint"}`}>
                          {SIDES[side].arrow} {lead ? row.positions[side] || SIDES[side].label : `No ${side} voice on this`}
                        </h3>
                        {lead && <Claim post={lead} />}
                        {rest.length > 0 && (
                          <details className="border-t border-black/10">
                            <summary className="cursor-pointer py-3.5 text-sm font-medium text-accent hover:underline">
                              {rest.length} more {side} {rest.length === 1 ? "claim" : "claims"}
                            </summary>
                            {rest.map((post) => <Claim key={post.claim.id} post={post} />)}
                          </details>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )) : (
            <div className="mt-6 grid items-start gap-5 md:grid-cols-2">
              {SIDE_ORDER.map((side) => (
                <section key={side} id={side} aria-labelledby={`${side}-heading`}
                  className={`min-w-0 scroll-mt-6 rounded-[18px] border px-6 sm:px-8 ${SIDES[side].panel}`}>
                  <h2 id={`${side}-heading`} className={`border-b border-black/10 py-5 font-mono text-sm font-semibold tracking-widest uppercase ${SIDES[side].text}`}>
                    {SIDES[side].arrow} {SIDES[side].label} · {debate.counts[side]} {debate.counts[side] === 1 ? "voice" : "voices"}
                  </h2>
                  {debate[side].map((post) => <Claim key={post.claim.id} post={post} />)}
                </section>
              ))}
            </div>
            )}
            <Link
              className="mt-6 inline-block text-accent hover:underline"
              href={`/topics/${encodeURIComponent(debate.topic.id)}?tab=compare&days=0`}
            >
              More on {debate.topic.name} →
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
