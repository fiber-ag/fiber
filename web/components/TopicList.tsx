import Link from "next/link";
import { Box, SubTitle } from "./Page";
import { TrackButton } from "./Prefs";
import type { Topic } from "@/lib/people";

const surname = (name: string) => name.trim().split(/\s+/).pop() ?? name;

/** A rail card of topics, each with the people who spoke on it last; `track` offers tracking beside each. */
export function TopicList({ title, topics, track = false }: { title: string; topics: Topic[]; track?: boolean }) {
  return (
    <Box className="px-5 pt-4 pb-4">
      <div className="flex items-baseline justify-between gap-3">
        <SubTitle>{title}</SubTitle>
        <Link href="/topics" className="shrink-0 text-[13px] font-medium text-accent hover:underline">All topics</Link>
      </div>
      {topics.length ? (
        <ul className="mt-1 divide-y divide-line">
          {topics.map((t) => (
            <li key={t.id} className="flex items-center gap-3 py-3 last:pb-0">
              <Link href={`/topics/${encodeURIComponent(t.id)}`} className="group min-w-0 flex-1">
                <p className="truncate text-[14.5px] font-medium text-ink group-hover:underline">{t.name}</p>
                <p className="mt-0.5 truncate text-[13px] text-ink-soft">
                  {t.voices.length ? t.voices.map((v) => surname(v.name)).join(", ") : `${t.claims} claims`}
                </p>
              </Link>
              {track && <TrackButton id={t.id} name={t.name} />}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-[14px] text-ink-soft">Nothing here yet.</p>
      )}
    </Box>
  );
}
