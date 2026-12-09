import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ClaimCard } from "@/components/ClaimCard";
import { MoveChips } from "@/components/StoryRow";
import { dayLabel, sourceName } from "@/lib/format";
import { getStory } from "@/lib/stories";

export const dynamic = "force-dynamic";

const STANCES = [
  { stance: "bullish", title: "Bullish", text: "text-bull" },
  { stance: "bearish", title: "Bearish", text: "text-bear" },
  { stance: "neutral", title: "Neutral", text: "text-ink-soft" },
] as const;

function Cites({ ids }: { ids: string[] }) {
  return (
    <span className="ml-1 whitespace-nowrap text-[12px]">
      {ids.map((id) => (
        <Link key={id} href={`/claims/${id}`} className="mr-1 text-accent hover:underline">[{id}]</Link>
      ))}
    </span>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-8">
      <h2 className="mb-3 text-[13px] font-semibold tracking-wide text-ink-faint uppercase">{title}</h2>
      {children}
    </section>
  );
}

export default async function StoryPage({ params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  const found = await getStory(id);
  if (!found) notFound();
  if (found.story.id !== id) redirect(`/stories/${found.story.id}`);
  const { story, brief, claims, moves } = found;
  const now = Date.now();

  const days: { label: string; claims: typeof claims }[] = [];
  for (const c of claims) {
    const label = dayLabel(c.first_said_at, now);
    const last = days[days.length - 1];
    if (last?.label === label) last.claims.push(c);
    else days.push({ label, claims: [c] });
  }

  const sources = new Map<string, { name: string; claims: Set<string> }>();
  for (const c of claims)
    for (const e of c.evidence) {
      const s = sources.get(e.episode.source_id) ?? { name: sourceName(e.episode.source_id, e.episode.url), claims: new Set<string>() };
      s.claims.add(c.id);
      sources.set(e.episode.source_id, s);
    }

  return (
    <div className="mx-auto max-w-2xl py-8">
      <Link href="/" className="text-[13px] text-ink-faint hover:text-ink">← Stories</Link>
      <h1 className="mt-6 text-[26px] leading-tight font-semibold">{story.title}</h1>
      <p className="mt-2 text-[13px] text-ink-faint tabular-nums">day {story.day} · {story.claims} claims · {story.sources} sources</p>
      {brief && <p className="mt-4 text-[17px] leading-relaxed">{brief.headline}</p>}

      {brief && brief.timeline.length > 0 && (
        <Section title="What happened">
          <ol className="space-y-3">
            {brief.timeline.map((t, i) => (
              <li key={i} className="grid grid-cols-[6.5rem_1fr] gap-3 text-[15px] leading-relaxed">
                <time className="text-ink-faint tabular-nums">{t.date}</time>
                <p>{t.text}<Cites ids={t.claims} /></p>
              </li>
            ))}
          </ol>
        </Section>
      )}

      {brief && brief.views.length > 0 && (
        <Section title="Who says what">
          <div className="space-y-4">
            {STANCES.map(({ stance, title, text }) => {
              const items = brief.views.filter((v) => v.stance === stance);
              return items.length > 0 && (
                <div key={stance}>
                  <h3 className={`text-[14px] font-semibold ${text}`}>{title}</h3>
                  <ul className="mt-1 list-disc space-y-1.5 pl-5 text-[15px] leading-relaxed">
                    {items.map((v, i) => <li key={i}>{v.text}<Cites ids={v.claims} /></li>)}
                  </ul>
                </div>
              );
            })}
          </div>
        </Section>
      )}

      {moves.length > 0 && (
        <Section title="Market after">
          <MoveChips moves={moves} />
          <p className="mt-2 text-xs text-ink-soft"><a href="https://www.coingecko.com/" className="hover:underline">Data: CoinGecko</a></p>
        </Section>
      )}

      {brief && brief.open_questions.length > 0 && (
        <Section title="Open questions">
          <ul className="list-disc space-y-1.5 pl-5 text-[15px] leading-relaxed">
            {brief.open_questions.map((q, i) => <li key={i}>{q.text}<Cites ids={q.claims} /></li>)}
          </ul>
        </Section>
      )}

      <Section title="All claims">
        {days.map((d) => (
          <div key={d.label} className="mb-4">
            <h3 className="border-b border-line pb-1 text-[13px] font-semibold text-ink-soft">{d.label}</h3>
            <div className="divide-y divide-line">
              {d.claims.map((c) => <ClaimCard key={c.id} claim={c} />)}
            </div>
          </div>
        ))}
      </Section>

      <Section title="Sources">
        <ul className="space-y-1 text-[14px]">
          {[...sources.values()].map((s) => (
            <li key={s.name} className="flex justify-between gap-4"><span>{s.name}</span><span className="text-ink-faint tabular-nums">{s.claims.size} claims</span></li>
          ))}
        </ul>
      </Section>
    </div>
  );
}
