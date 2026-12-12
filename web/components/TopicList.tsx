import Link from "next/link";
import { Box } from "./Page";
import { TrackButton } from "./Prefs";
import type { Topic } from "@/lib/people";

const surname = (name: string) => name.trim().split(/\s+/).pop() ?? name;

/** A rail card of topics, each with the people who spoke on it last; `track` offers tracking beside each. */
export function TopicList({ title, topics, track = false }: { title: string; topics: Topic[]; track?: boolean }) {
  return (
    <Box className="px-[25px] pt-[25px] pb-5">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[21px] font-semibold tracking-[-0.03em] text-ink">{title}</h2>
        <Link href="/topics" className="shrink-0 text-[14px] font-medium text-accent hover:underline">All topics</Link>
      </div>
      {topics.length ? (
        <ul className="mt-1 divide-y divide-line">
          {topics.map((t) => (
            <li key={t.id} className="flex items-center gap-3 py-4 last:pb-0">
              <Link href={`/topics/${encodeURIComponent(t.id)}`} className="group min-w-0 flex-1">
                <p className="truncate text-[17px] font-semibold text-ink group-hover:underline">{t.name}</p>
                <p className="mt-1 truncate text-[15px] text-ink-soft">
                  {t.voices.length ? t.voices.map((v) => surname(v.name)).join(", ") : `${t.claims} claims`}
                </p>
              </Link>
              {track && <TrackButton id={t.id} name={t.name} />}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-[15px] text-ink-soft">Nothing here yet.</p>
      )}
    </Box>
  );
}
