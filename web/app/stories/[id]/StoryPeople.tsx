import Link from "next/link";
import { Portrait } from "@/components/Portrait";
import { Source } from "@/components/VoicePost";
import { withoutSpeaker } from "@/lib/format";
import { timelineHref, type VoicePost } from "@/lib/voices";

const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

function Statement({ post, story }: { post: VoicePost; story: string }) {
  const { claim, quote, person } = post;
  const summary = withoutSpeaker(claim.statement, person.name);
  return (
    <div className="mt-3">
      <Link href={`/claims/${claim.id}?story=${story}`} className="block text-[17px] leading-relaxed hover:text-accent sm:text-lg">
        {quote ? <blockquote className="font-[Georgia,serif] text-[21px] leading-snug sm:text-2xl">“{quote}”</blockquote> : summary}
      </Link>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink-soft">
        <span>{quote ? "Direct quote" : "Summary"}{claim.kind === "prediction" && " · Forecast"}</span>
        <time dateTime={post.at}>{date.format(new Date(post.at))}</time>
        <span className="text-accent"><Source post={post} /></span>
      </div>
    </div>
  );
}

export function StoryPeople({ groups, story }: { groups: VoicePost[][]; story: string }) {
  return (
    <section>
      <h2 className="mb-4 text-xl font-semibold tracking-tight">What people are saying</h2>
      <div className="space-y-4">
        {groups.map(([post, ...more]) => {
          const { person } = post;
          return (
            <article key={person.id} className="rounded-2xl border border-line bg-white p-5 sm:p-6">
              <h3>
                <Link href={timelineHref(person.id)} className="inline-flex items-center gap-3 align-top text-lg font-semibold tracking-tight hover:underline">
                  <Portrait person={person} size="small" />
                  <span>
                    {person.name}
                    {person.headline && <span className="block text-sm font-normal tracking-normal text-ink-soft">{person.headline}</span>}
                  </span>
                </Link>
              </h3>
              <Statement post={post} story={story} />
              {more.length > 0 && (
                <details className="mt-4 border-t border-line pt-3">
                  <summary className="cursor-pointer text-sm font-medium text-accent">{more.length} more from {person.name}</summary>
                  <div className="divide-y divide-line">
                    {more.map(p => <div key={p.claim.id} className="py-2"><Statement post={p} story={story} /></div>)}
                  </div>
                </details>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
