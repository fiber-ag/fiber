import Link from "next/link";
import { timelineHref, type VoicePost } from "@/lib/voices";
import { entityHref, idType } from "@/lib/format";
import { EntityChip } from "./EntityChip";
import { PlatformLogo } from "./PlatformLogo";
import { Avatar } from "./Avatar";
import { PostTime } from "./PostTime";
import { CoinGeckoCredit } from "./CoinGeckoCredit";
import { SIDES } from "./StanceSplit";

export function Speaker({ post, compact = false }: { post: VoicePost; compact?: boolean }) {
  const { person, claim } = post;
  return (
    <div className="flex items-center justify-between gap-2">
      <Link className="group flex min-w-0 items-center gap-3.5" href={timelineHref(person.id)}>
        <Avatar {...person} className={compact ? "size-10 text-sm sm:size-11" : "size-12 text-base sm:size-14"} />
        <div className="min-w-0">
          <div className={`font-semibold tracking-tight group-hover:underline ${compact ? "text-base" : "text-lg sm:text-xl"}`}>{person.name}</div>
          {person.headline && <p className="text-sm leading-snug text-ink-soft wrap-anywhere">{person.headline}</p>}
          <div className={compact ? "text-[13px] text-ink-faint" : "text-sm opacity-70"}>
            <PostTime at={post.at} /> ·{" "}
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
    </div>
  );
}

export function Words({ post, compact = false }: { post: VoicePost; compact?: boolean }) {
  return (
    <Link
      href={`/claims/${post.claim.id}`}
      className={`block font-[Georgia,serif] tracking-[-0.015em] wrap-anywhere decoration-1 underline-offset-4 hover:underline ${
        compact ? "my-3 text-lg leading-snug sm:text-[20px]" : "my-4 text-[23px] leading-[1.3] sm:text-[28px]"
      }`}
    >
      {post.quote ? <>“{post.quote}”</> : post.claim.statement}
    </Link>
  );
}

export function Source({ post }: { post: VoicePost }) {
  const { source } = post;
  return (
    <span className="inline-flex max-w-full flex-col items-end gap-0.5 align-middle">
      {source ? (
        <a href={source.href} target="_blank" rel="noreferrer" title={source.label}
          className="inline-flex min-h-6 max-w-full items-center gap-1.5 text-sm font-medium text-ink-soft hover:text-accent hover:underline">
          {source.platform ? (
            <>
              <PlatformLogo platform={source.platform} />
              <span className="sr-only">{source.platform === "x" ? "View post on X" : "Watch on YouTube"}</span>
              {source.timestamp && <span className="tabular-nums">{source.timestamp}</span>}
            </>
          ) : <span className="wrap-anywhere">{source.label}</span>}
          <span aria-hidden="true">↗</span>
        </a>
      ) : (
        <Link href={`/claims/${post.claim.id}`} className="text-sm hover:underline">Evidence →</Link>
      )}
      {post.sourceId === "coingecko-news" && <CoinGeckoCredit compact />}
    </span>
  );
}

export function VoiceTargets({ claim }: { claim: VoicePost["claim"] }) {
  const { stance } = claim;
  const targets = claim.entities
    .filter(target => !claim.speakers.some(speaker => speaker.entity_id === target.id))
    .sort((a, b) => Number(b.id === stance?.entity_id) - Number(a.id === stance?.entity_id));
  return targets.map(target => (
    <span key={target.id} className="inline-flex max-w-full items-center gap-1.5 wrap-anywhere">
      <EntityChip {...target} person={target.type === "person"} href={entityHref({ id: target.id, type: idType(target.id) })} />
      {stance?.entity_id === target.id && (
        <span className={`rounded-md px-2 py-1 text-xs capitalize ${stance.value === "bullish" ? "bg-emerald-50 text-emerald-800" : stance.value === "bearish" ? "bg-red-50 text-red-800" : "bg-surface text-ink-soft"}`}>
          {stance.value}
        </span>
      )}
    </span>
  ));
}

export function VoiceCard({ post }: { post: VoicePost }) {
  const stance = post.claim.stance?.value;
  return (
    <article className={`flex min-w-0 flex-col rounded-2xl border p-5 ${stance === "bullish" || stance === "bearish" ? SIDES[stance].panel : "border-line bg-white"}`}>
      <Speaker post={post} compact />
      <div className="flex-1">
        <Words post={post} compact />
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
        <VoiceTargets claim={post.claim} />
        <div className="ml-auto min-w-0">
          <Source post={post} />
        </div>
      </div>
    </article>
  );
}
export function VoiceRow({ post }: { post: VoicePost }) {
  const { claim } = post;
  return (
    <article className="border-b border-line py-5">
      <Speaker post={post} compact />
      <Words post={post} compact />
      <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
        <VoiceTargets claim={claim} />
        <div className="ml-auto min-w-0">
          <Source post={post} />
        </div>
      </div>
    </article>
  );
}
