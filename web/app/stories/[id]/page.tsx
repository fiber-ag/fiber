import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ClaimCard } from "@/components/ClaimCard";
import { EntityChip } from "@/components/EntityChip";
import { Avatar } from "@/components/Avatar";
import { MoveList, plural, StoryPulse } from "@/components/StoryRow";
import { dayLabel, entityHref, idType, sourceName } from "@/lib/format";
import type { ClaimView } from "@/lib/claims";
import { getStory } from "@/lib/stories";

export const dynamic = "force-dynamic";

const STANCES = [
  { stance: "bullish", title: "Bullish", text: "text-bull", mark: "bg-bull/12" },
  { stance: "bearish", title: "Bearish", text: "text-bear", mark: "bg-bear/12" },
  { stance: "neutral", title: "Neutral", text: "text-ink-soft", mark: "bg-sunk" },
] as const;

/** The view's text with its point marked, so a skimming reader catches the gist; text without a point renders plain. */
function WithPoint({ text, point, mark }: { text: string; point?: string; mark: string }) {
  const at = point ? text.indexOf(point) : -1;
  if (!point || at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className={`rounded-[3px] px-0.5 font-medium text-ink [box-decoration-break:clone] ${mark}`}>{point}</mark>
      {text.slice(at + point.length)}
    </>
  );
}

function Cites({ ids }: { ids: string[] }) {
  return (
    <span className="ml-1 whitespace-nowrap text-[12px]">
      {ids.map((id) => (
        <Link key={id} href={`/claims/${id}`} className="mr-1 text-accent hover:underline">[{id}]</Link>
      ))}
    </span>
  );
}

type Speaker = { id: string; name: string; image: string | null };

/** The named speakers of the claims a brief item cites, each once. */
function speakersOf(ids: string[], byId: Map<string, ClaimView>): Speaker[] {
  const out = new Map<string, Speaker>();
  for (const id of ids)
    for (const sp of byId.get(id)?.speakers ?? [])
      if (sp.entity_id && !out.has(sp.entity_id)) out.set(sp.entity_id, { id: sp.entity_id, name: sp.name, image: sp.image });
  return [...out.values()];
}

/** Speaker portraits, overlapped; hovering one opens its peek card with who the person is. */
function Faces({ people }: { people: Speaker[] }) {
  return (
    <span className="flex shrink-0 -space-x-2 pt-0.5">
      {people.map((p) => {
        const person = idType(p.id) === "person";
        return (
          <EntityChip key={p.id} id={p.id} name={p.name} image={p.image} person={person} href={entityHref({ id: p.id, type: idType(p.id) })}>
            <Avatar name={p.name} image={p.image} person={person} className="size-8 text-[11px] ring-2 ring-bg" />
          </EntityChip>
        );
      })}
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
  const byId = new Map(claims.map((c) => [c.id, c]));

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
    <div className="mx-auto max-w-6xl py-8">
      <Link href="/stories" className="text-[13px] text-ink-faint hover:text-ink">← Stories</Link>
      <h1 className="mt-6 text-[26px] leading-tight font-semibold">{story.title}</h1>
      <p className="mt-2 flex flex-wrap gap-x-3 text-[13px] text-ink-faint tabular-nums">
        <StoryPulse story={story} />
        {story.today.claims > 0 && <span>{plural(story.today.claims, "claim")} · {plural(story.today.sources, "source")} today</span>}
        <span>day {story.day}</span>
        <span>{story.claims} claims · {story.sources} sources</span>
      </p>
      {brief && <p className="mt-4 max-w-4xl text-[18px] leading-relaxed">{brief.headline}</p>}

      <div className="mt-2 grid gap-x-12 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0">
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
                {STANCES.map(({ stance, title, text, mark }) => {
                  const items = brief.views.filter((v) => v.stance === stance);
                  return items.length > 0 && (
                    <div key={stance}>
                      <h3 className={`text-[14px] font-semibold ${text}`}>{title}</h3>
                      <ul className="mt-2 space-y-3 text-[15px] leading-relaxed">
                        {items.map((v, i) => {
                          const people = speakersOf(v.claims, byId);
                          return (
                            <li key={i} className="flex gap-3">
                              {people.length > 0 ? <Faces people={people} /> : <span className="mt-2.5 size-1.5 shrink-0 rounded-full bg-ink-faint" />}
                              <p><WithPoint text={v.text} point={v.point} mark={mark} /><Cites ids={v.claims} /></p>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  );
                })}
              </div>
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
                <h3 className="pb-2 text-[13px] font-semibold text-ink-soft">{d.label}</h3>
                <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg px-5">
                  {d.claims.map((c) => <ClaimCard key={c.id} claim={c} />)}
                </div>
              </div>
            ))}
          </Section>
        </div>
        <aside className="lg:sticky lg:top-6 lg:self-start">
          {moves.length > 0 && (
            <Section title="Market since it began">
              <MoveList moves={moves} />
              <p className="mt-2 text-xs text-ink-soft"><a href="https://www.coingecko.com/" className="hover:underline">Data: CoinGecko</a></p>
            </Section>
          )}

          <Section title="Sources">
            <ul className="space-y-1 text-[14px]">
              {[...sources.values()].map((s) => (
                <li key={s.name} className="flex justify-between gap-4"><span>{s.name}</span><span className="text-ink-faint tabular-nums">{s.claims.size} claims</span></li>
              ))}
            </ul>
          </Section>
        </aside>
      </div>
    </div>
  );
}
