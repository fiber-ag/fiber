import Link from "next/link";
import { PostTime } from "@/components/PostTime";
import { Source, Speaker } from "@/components/VoicePost";
import type { VoicePost } from "@/lib/voices";

function Statement({ post, story, extra = false }: { post: VoicePost; story: string; extra?: boolean }) {
  const { claim, quote } = post;
  return (
    <div className="grid min-w-0 gap-3 py-5 sm:grid-cols-[minmax(0,1fr)_auto]">
      <div className="min-w-0">
        {extra ? (
          <span className="text-sm text-ink-soft"><PostTime at={post.at} /> · {quote ? "Direct quote" : "Summary"}</span>
        ) : <Speaker post={post} compact />}
      </div>
      <Link href={`/claims/${claim.id}?story=${story}`} className="block hover:text-accent sm:col-span-2">
        {quote ? <blockquote className="font-[Georgia,serif] text-[19px] leading-[1.45]">“{quote}”</blockquote> :
          <p className="text-base leading-relaxed">{claim.statement}</p>}
      </Link>
      <div className="flex justify-end text-right sm:col-start-2 sm:row-start-1 sm:max-w-48"><Source post={post} /></div>
    </div>
  );
}

export function StoryPeople({ groups, story }: { groups: VoicePost[][]; story: string }) {
  return (
    <section aria-label="What people are saying" className="divide-y divide-line rounded-[16px] border border-line bg-white px-4 sm:px-6">
      {groups.map(([post, ...more]) => (
        <article key={post.person.id}>
          <Statement post={post} story={story} />
          {more.length > 0 && (
            <details className="pb-4">
              <summary className="cursor-pointer text-sm font-medium text-accent">
                {more.length} more from {post.person.name}
              </summary>
              <div className="mt-3 divide-y divide-line border-l-2 border-line pl-4">
                {more.map(p => <Statement key={p.claim.id} post={p} story={story} extra />)}
              </div>
            </details>
          )}
        </article>
      ))}
    </section>
  );
}
