import Link from "next/link";
import { Avatar } from "./Avatar";
import { Box, Label, OutLink } from "./Page";
import { SaveButton } from "./Prefs";
import { entityHref, idType, sourceName, withoutSpeaker } from "@/lib/format";
import { kindLabel, topicsOf, type Talk, type TalkQuote } from "@/lib/posts";

export const talkDate = (iso: string, year = true) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(year && { year: "numeric" }), timeZone: "UTC" });

export const play = (
  <svg viewBox="0 0 24 24" fill="currentColor" className="ml-0.5 size-[11px]" aria-hidden>
    <path d="M7 4.5v15l12-7.5z" />
  </svg>
);

/** One moment: a play button that opens the recording there, the clock, its topic, and what was claimed in serif. */
export function QuoteRow({ q, speaker = false }: { q: TalkQuote; speaker?: boolean }) {
  const topic = topicsOf(q.claim)[0];
  const who = q.claim.speakers[0];
  return (
    <li className="px-4 py-4 sm:px-5">
      <div className="flex items-center gap-2.5">
        <a href={q.url} target="_blank" rel="noreferrer" aria-label={`Play from ${q.clock ?? "the start"}`} className="grid size-7 shrink-0 place-items-center rounded-full bg-accent text-white hover:bg-ink">
          {play}
        </a>
        {q.clock && <span className="font-mono text-[13px] text-accent">{q.clock}</span>}
        {topic ? (
          <Link href={`/topics/${encodeURIComponent(topic.id)}`} className="min-w-0 truncate text-[15px] font-semibold text-ink hover:underline">
            {topic.name}
          </Link>
        ) : (
          <span className="text-[15px] font-semibold text-ink">{kindLabel(q.claim)}</span>
        )}
        {speaker && who && (
          who.entity_id ? (
            <Link href={entityHref({ id: who.entity_id, type: idType(who.entity_id) })} className="hidden truncate text-[13.5px] text-ink-soft hover:underline sm:inline">· {who.name}</Link>
          ) : (
            <span className="hidden truncate text-[13.5px] text-ink-soft sm:inline">· {who.name}</span>
          )
        )}
        <span className="ml-auto">
          <SaveButton id={q.claim.id} />
        </span>
      </div>
      <Link href={`/claims/${q.claim.id}`} className="mt-2.5 block border-l-2 border-accent py-0.5 pl-4 font-serif text-[17px] leading-[1.45] tracking-[-0.01em] text-ink hover:text-accent sm:ml-[38px] sm:text-[19px]">
        {withoutSpeaker(q.claim.statement, who?.name)}
      </Link>
    </li>
  );
}

/** A recorded talk: when, what, a link to the recording, then its quotes in the order they were said. */
export function TalkCard({ talk, showSpeaker = false }: { talk: Talk; showSpeaker?: boolean }) {
  const speaker = talk.speakers[0];
  return (
    <Box>
      <header className="bg-accent-chip/70 px-4 py-4 sm:px-5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <Label>
            {talk.url.includes("youtube.") ? "Recorded talk" : "Stream"}
            <span className="mx-3">/</span>
            {talkDate(talk.at)}
          </Label>
          <OutLink href={talk.url} className="ml-auto">
            Open on {talk.url.includes("youtube.") ? "YouTube" : "source"}
          </OutLink>
        </div>
        <h2 className="mt-1.5 text-[16px] leading-snug font-semibold tracking-[-0.01em] text-ink sm:text-[17px]">{talk.title}</h2>
        {showSpeaker && speaker && (
          <div className="mt-1.5 flex items-center gap-2 text-[13.5px] text-ink-soft">
            <Avatar name={speaker.name} image={speaker.image} className="size-5 text-[9px]" />
            {speaker.entity_id ? (
              <Link href={entityHref({ id: speaker.entity_id, type: idType(speaker.entity_id) })} className="hover:underline">{speaker.name}</Link>
            ) : (
              speaker.name
            )}
            {talk.speakers.length > 1 && <span>+{talk.speakers.length - 1}</span>}
          </div>
        )}
      </header>
      <ul className="divide-y divide-line">
        {talk.quotes.map((q) => (
          <QuoteRow key={q.claim.id} q={q} speaker={showSpeaker && talk.speakers.length > 1} />
        ))}
      </ul>
    </Box>
  );
}

/** The rail's pick from a talk: who, the first claim taken from it, and where to watch it. */
export function FeaturedQuote({ talk }: { talk: Talk }) {
  const q = talk.quotes[0];
  const who = q.claim.speakers[0] ?? talk.speakers[0];
  return (
    <Box className="p-5">
      <Label>
        From a talk<span className="mx-3">/</span>
        {talkDate(talk.at, false)}
      </Label>
      {who && (
        <div className="mt-4 flex items-center gap-2.5">
          <Avatar name={who.name} image={who.image} className="size-8 text-[11px]" />
          {who.entity_id ? (
            <Link href={entityHref({ id: who.entity_id, type: idType(who.entity_id) })} className="text-[15px] font-semibold text-ink hover:underline">{who.name}</Link>
          ) : (
            <span className="text-[15px] font-semibold text-ink">{who.name}</span>
          )}
        </div>
      )}
      <Link href={`/claims/${q.claim.id}`} className="mt-3 mb-4 block border-l-2 border-accent py-0.5 pl-4 font-serif text-[18px] leading-[1.42] tracking-[-0.01em] text-ink hover:text-accent">
        {withoutSpeaker(q.claim.statement, who?.name)}
      </Link>
      <a href={q.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-2.5 text-[14px] font-medium text-accent hover:underline">
        <span className="grid size-7 place-items-center rounded-full bg-accent text-white">{play}</span>
        {q.clock ? `Watch at ${q.clock}` : "Watch"} ↗
      </a>
      <p className="mt-2.5 truncate text-[13.5px] text-ink-soft" title={talk.title}>
        {sourceName(talk.sourceId)}
        {talk.url.includes("youtube.") && " · YouTube"}
      </p>
    </Box>
  );
}
