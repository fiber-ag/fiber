import Link from "next/link";
import { Box, Label, OutLink } from "./Page";
import { SaveButton } from "./Prefs";
import { entityHref, idType, sourceName } from "@/lib/format";
import { kindLabel, topicsOf, talkTopics, recordingAttribution, type Talk, type TalkQuote } from "@/lib/posts";

export const talkDate = (iso: string, year = true) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(year && { year: "numeric" }), timeZone: "UTC" });

export const play = (
  <svg viewBox="0 0 24 24" fill="currentColor" className="ml-0.5 size-[11px]" aria-hidden>
    <path d="M7 4.5v15l12-7.5z" />
  </svg>
);

function Excerpt({ q, episodeId }: { q: TalkQuote; episodeId: string }) {
  const topic = topicsOf(q.claim)[0];
  const { speaker, label } = recordingAttribution(q.claim, episodeId);
  return (
    <li className="py-3">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {topic ? (
            <Link href={`/topics/${encodeURIComponent(topic.id)}`} className="text-[15px] font-semibold text-ink hover:underline">
              {topic.name}
            </Link>
          ) : (
            <span className="text-[15px] font-semibold text-ink">{kindLabel(q.claim)}</span>
          )}
          <p className="text-[13px] text-ink-soft">
            {speaker?.entity_id ? <Link className="hover:underline" href={entityHref({ id: speaker.entity_id, type: idType(speaker.entity_id) })}>{label}</Link> : label}
            {speaker?.headline && <span className="before:mx-1.5 before:content-['·']" data-speaker-headline>{speaker.headline}</span>}
          </p>
        </div>
        <SaveButton id={q.claim.id} label />
      </div>
      <Link href={`/claims/${q.claim.id}`} className="mt-1.5 block text-[16px] leading-[1.5] text-ink hover:text-accent">
        {q.claim.statement}
      </Link>
      {q.quote && q.quote !== q.claim.statement && (
        <details className="mt-2 text-[13px] text-ink-soft">
          <summary className="w-fit cursor-pointer">Transcript excerpt</summary>
          <blockquote className="mt-2 border-l-2 border-accent pl-3 font-serif text-[17px] text-ink">{q.quote}</blockquote>
        </details>
      )}
    </li>
  );
}

export function TalkCard({ talk, showSpeaker = false }: { talk: Talk; showSpeaker?: boolean }) {
  const subjects = talkTopics(talk).slice(0, 3).map((t) => t.name).join(" · ");
  const moments = new Map<string, TalkQuote[]>();
  for (const q of talk.quotes) {
    const key = q.clock ?? q.claim.id;
    if (!moments.has(key)) moments.set(key, []);
    moments.get(key)!.push(q);
  }
  return (
    <Box>
      <header className="bg-accent-chip/70 px-4 py-4 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label>{sourceName(talk.sourceId)} · {talkDate(talk.at)}</Label>
          <OutLink href={talk.url}>Full recording</OutLink>
        </div>
        <h2 className="mt-2 text-[17px] font-medium leading-snug">{subjects || talk.title}</h2>
        {subjects && <p className="mt-1 text-[13px] text-ink-soft">{talk.title}</p>}
        {showSpeaker && talk.speakers.length > 1 && (
          <p className="mt-1 text-[13px] text-ink-soft">{talk.speakers.length} people and sources cited</p>
        )}
      </header>
      <ul className="divide-y divide-line">
        {Array.from(moments, ([key, entries]) => (
          <li key={key} className="px-4 pt-3 pb-1 sm:px-5">
            <a href={entries[0].url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 text-[14px] font-medium text-accent hover:underline">
              <span className="grid size-7 shrink-0 place-items-center rounded-full bg-accent text-white">{play}</span>
              {entries[0].clock ? `Play from ${entries[0].clock}` : "Play recording"}
            </a>
            {entries.length > 1 && <span className="ml-3 text-[13px] text-ink-soft">{entries.length} excerpts</span>}
            <ul className="divide-y divide-line sm:ml-9">
              {entries.map((q) => <Excerpt key={q.claim.id} q={q} episodeId={talk.id} />)}
            </ul>
          </li>
        ))}
      </ul>
    </Box>
  );
}

/** The rail's pick from a talk: who, the first claim taken from it, and where to watch it. */
export function FeaturedQuote({ talk }: { talk: Talk }) {
  const q = talk.quotes[0];
  const { label } = recordingAttribution(q.claim, talk.id);
  return (
    <Box className="p-5">
      <Label>
        From a talk<span className="mx-3">/</span>
        {talkDate(talk.at, false)}
      </Label>
      <p className="mt-3 text-[14px] text-ink-soft">{label}</p>
      <Link href={`/claims/${q.claim.id}`} className="mt-2 mb-3 block text-[16px] leading-[1.5] text-ink hover:text-accent">
        {q.claim.statement}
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
