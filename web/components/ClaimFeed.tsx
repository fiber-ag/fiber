"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { groupTalks, postGroups, speakerOf, topicsOf } from "@/lib/posts";
import { TalkCard, talkDate } from "./TalkCard";
import { ClaimCard } from "./ClaimCard";
import { PersonPost } from "./PersonPost";
import type { ClaimView } from "@/lib/claims";
import { LogoSpinner } from "./LogoSpinner";

/**
 * Resolved claims for `query` in the order the query sorts them; the next page loads from /api/claims as the reader
 * nears the end. `post` shows each as a person's post (the reader pages) rather than a claim card.
 */
export function ClaimFeed({ initial, cursor, query, post = false, empty, shown = [], layout = "list" }: { initial: ClaimView[]; cursor: string | null; query: string; post?: boolean; layout?: "list" | "grid" | "talks" | "personal" | "profile"; empty?: React.ReactNode; shown?: string[] }) {
  const [items, setItems] = useState(initial);
  const [next, setNext] = useState(cursor);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const sentinel = useRef<HTMLDivElement>(null);
  const about = useMemo(() => new URLSearchParams(query).getAll("speaker"), [query]);

  useEffect(() => {
    const el = sentinel.current;
    if (!el || !next || loading || failed) return;
    const io = new IntersectionObserver(
      async ([e]) => {
        if (!e.isIntersecting) return;
        io.disconnect();
        setLoading(true);
        try {
          const p = new URLSearchParams(query);
          p.set("cursor", next);
          const response = await fetch(`/api/claims?${p}`);
          if (!response.ok) throw new Error("Unable to load statements");
          const page: { claims: ClaimView[]; next_cursor: string | null } = await response.json();
          setItems((cur) => {
            const seen = new Set(cur.map((x) => x.id));
            return [...cur, ...page.claims.filter((x) => !seen.has(x.id))];
          });
          setNext(page.next_cursor);
        } catch {
          setFailed(true);
        } finally {
          setLoading(false);
        }
      },
      { rootMargin: "1200px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [next, loading, failed, query]);

  const displayed = new Set(shown);
  const remaining = items.filter((item) => !displayed.has(item.id));
  const talks = layout === "talks" ? groupTalks(remaining) : [];
  const recorded = new Set(talks.flatMap(t => t.quotes.map(q => q.claim.id)));
  if (shown.length && !remaining.length && !next) return null;
  if (!items.length) return empty ?? <p className="py-12 text-center text-ink-soft">Nothing matches these filters yet.</p>;

  return (
    <div>
      {talks.length > 0 && <div className="space-y-4">{talks.map(t => <TalkCard key={t.id} talk={t} showSpeaker />)}</div>}
      {layout === "personal" || layout === "profile" ? (
        <div className="space-y-4">
          {postGroups(remaining, about, layout === "profile").map(group => {
            const first = group.items[0];
            const topic = topicsOf(first)[0];
            const speaker = speakerOf(first, about);
            const profile = layout === "profile";
            const id = profile ? topic?.id : speaker?.entity_id;
            const label = profile ? topic?.name : speaker?.name;
            return (
              <section key={first.id} className="rounded-xl border border-line bg-bg">
                <h2 className="flex flex-wrap items-center gap-2 rounded-t-xl bg-surface px-4 py-2 text-sm text-ink-soft">
                  {id && label && <Link className="font-medium text-accent hover:underline" href={`/${profile ? "topics" : "people"}/${encodeURIComponent(id)}`}>{label}</Link>}
                  {!profile && id && speaker?.headline && <span data-speaker-headline>{speaker.headline}</span>}
                  <time dateTime={first.first_said_at}>{talkDate(first.first_said_at)}</time>
                </h2>
                <div className="divide-y divide-line">
                  {group.items.map(c => <PersonPost key={c.id} claim={c} about={about} compact={profile || !!id} />)}
                </div>
              </section>
            );
          })}
        </div>
      ) : post ? (
        <div className="divide-y divide-line rounded-xl border border-line bg-bg empty:hidden">
          {remaining.filter(c => !recorded.has(c.id)).map((c) => (
            <PersonPost key={c.id} claim={c} about={about} />
          ))}
        </div>
      ) : layout === "grid" ? (
        <div className="grid items-start gap-4 md:grid-cols-2">
          {remaining.map((c) => (
            <div key={c.id} className="min-w-0 rounded-xl border border-line bg-bg px-5"><ClaimCard claim={c} /></div>
          ))}
        </div>
      ) : (
        <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg px-5">
          {remaining.map((c) => (
            <ClaimCard key={c.id} claim={c} />
          ))}
        </div>
      )}
      <div ref={sentinel} className="py-6 text-center text-[13px] text-ink-faint">
        {failed ? <button className="text-accent" onClick={() => setFailed(false)}>Couldn’t load more. Try again</button> : loading ? <span className="inline-flex items-center gap-2"><LogoSpinner size={20} label="" />Loading more statements…</span> : next ? "" : "You're all caught up."}
      </div>
    </div>
  );
}
