import Link from "next/link";
import { timelineHref, type VoicePost } from "@/lib/voices";
import { topicsOf } from "@/lib/posts";
import { Avatar } from "./Avatar";
import { SaveButton } from "./Prefs";

const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

export function Speaker({ post }: { post: VoicePost }) {
  const { person, claim } = post;
  return (
    <div className="flex items-center justify-between gap-2">
      <Link className="group flex min-w-0 items-center gap-3.5" href={timelineHref(person.id)}>
        <Avatar {...person} className="size-12 text-base sm:size-14" />
        <div className="min-w-0">
          <div className="text-lg font-semibold tracking-tight group-hover:underline sm:text-xl">{person.name}</div>
          <div className="text-sm opacity-70">
            {date.format(new Date(post.at))} ·{" "}
            {claim.kind === "prediction"
              ? post.quote
                ? "Prediction"
                : "Prediction summary"
              : post.quote
                ? "Direct quote"
                : "Summary"}
          </div>
        </div>
      </Link>
      <SaveButton id={claim.id} />
    </div>
  );
}

export function Words({ post }: { post: VoicePost }) {
  return (
    <Link
      href={`/claims/${post.claim.id}`}
      className="my-4 block font-[Georgia,serif] text-[23px] leading-[1.3] tracking-[-0.015em] wrap-anywhere hover:underline decoration-1 underline-offset-4 sm:text-[28px]"
    >
      {post.quote ? <>“{post.quote}”</> : post.claim.statement}
    </Link>
  );
}

export function Source({ post }: { post: VoicePost }) {
  return post.source ? (
    <a href={post.source.href} target="_blank" rel="noreferrer" className="text-sm opacity-75 hover:underline">
      {post.source.label} ↗
    </a>
  ) : (
    <Link href={`/claims/${post.claim.id}`} className="text-sm hover:underline">
      Evidence →
    </Link>
  );
}

export function VoiceRow({ post }: { post: VoicePost }) {
  const { claim } = post;
  const stance = claim.stance;
  const topics = topicsOf(claim).sort((a, b) => Number(b.id === stance?.entity_id) - Number(a.id === stance?.entity_id));
  return (
    <article className="border-b border-line py-6 sm:py-7">
      <Speaker post={post} />
      <Words post={post} />
      <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
        {topics.slice(0, stance && stance.value !== "neutral" ? 1 : 2).map((t) => (
          <Link
            key={t.id}
            className="rounded-md bg-[#f3f4f7] px-2.5 py-1 hover:underline"
            href={`/topics/${encodeURIComponent(t.id)}`}
          >
            {t.name}
          </Link>
        ))}
        {stance && stance.value !== "neutral" && (
          <span
            className={`rounded-md px-2.5 py-1 capitalize ${stance.value === "bullish" ? "bg-emerald-50 text-emerald-800" : "bg-red-50 text-red-800"}`}
          >
            {stance.value}
          </span>
        )}
        <div className="ml-auto">
          <Source post={post} />
        </div>
      </div>
    </article>
  );
}
