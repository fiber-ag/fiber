import Link from "next/link";
import { PostTime } from "@/components/PostTime";
import { notFound } from "next/navigation";
import { EntityAbout, hasAbout } from "@/components/EntityHeader";
import { Portrait } from "@/components/Portrait";
import { FollowButton } from "@/components/Prefs";
import { Source } from "@/components/VoicePost";
import { claimsByIds, listClaims, type ClaimView } from "@/lib/claims";
import { entityHref, idType } from "@/lib/format";
import { kindLabel, groupTalks } from "@/lib/posts";
import { readPrefs } from "@/lib/prefs-server";
import { getEntity } from "@/lib/queries";
import { voicePost } from "@/lib/voices";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string; cursor?: string; session?: string }>;
};

const date = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });

async function recordedClaims(id: string) {
  const claims: ClaimView[] = [];
  let cursor: string | null = null;
  do {
    const page = await listClaims({ speakers: [id], recordings: true, limit: 200, cursor });
    claims.push(...page.claims);
    cursor = page.next_cursor;
  } while (cursor);
  return claims;
}

export default async function PersonPage({ params, searchParams }: Props) {
  const id = decodeURIComponent((await params).id);
  const person = await getEntity(id);
  if (!person || person.type !== "person") notFound();
  const sp = await searchParams;
  const base = `/people/${encodeURIComponent(id)}`;
  const subtitle = person.speakerHeadline;
  const [recordings, initial] = await Promise.all([
    recordedClaims(id),
    listClaims({
      ...(sp.tab === "about" ? { entity: id, excludeSpeaker: id } : { speakers: [id] }),
      kind: sp.tab === "opinion" ? "opinion" : sp.tab === "predictions" ? "prediction" : null,
      limit: 20,
      cursor: typeof sp.cursor === "string" ? sp.cursor : null,
    }),
  ]);
  const sessions = groupTalks(recordings, person);
  const selected = sessions.find((s) => s.id === sp.session);
  const mentionsOnly = !selected && !sp.tab && !sp.cursor && !initial.claims.length;
  const page = mentionsOnly ? await listClaims({ entity: id, excludeSpeaker: id, limit: 20 }) : initial;
  const about = !selected && (sp.tab === "about" || mentionsOnly);
  const tab = about ? "about" : sp.tab === "opinion" || sp.tab === "saved" || sp.tab === "predictions" ? sp.tab : "";
  const sessionHref = (key: string) => `${base}?session=${key}#claims`;
  const tabs = [
    { id: "", label: "All claims", href: base + "?tab=said#claims" },
    { id: "opinion", label: "Opinions", href: base + "?tab=opinion#claims" },
    ...sessions.map((s) => ({ id: s.id, label: s.title, href: sessionHref(s.id) })),
    { id: "about", label: "About", href: base + "?tab=about#claims" },
  ];
  const claims = selected
    ? selected.quotes.map((q) => q.claim)
    : tab === "saved"
      ? (await claimsByIds((await readPrefs()).saved)).filter((c) => c.speakers.some((p) => p.entity_id === id))
      : page.claims;
  const cursor = !selected && tab !== "saved" ? page.next_cursor : null;
  return (
    <div className="min-h-screen bg-white text-[#171923] [--accent:#4054db]">
      <div className="mx-auto max-w-[960px] px-4 py-7 sm:px-10 sm:py-11">
        <Link href="/people" className="inline-flex items-center gap-2 text-sm font-medium text-[#686c79] hover:text-accent">
          <svg className="size-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7">
            <path d="m10 3-5 5 5 5" />
          </svg>
          People
        </Link>
        <div className="mt-6 flex flex-wrap items-center gap-4 sm:gap-6">
          <Portrait person={person} size="profile" />
          <div className="min-w-[140px] flex-1">
            <h1 className="text-3xl leading-tight font-semibold tracking-tight sm:text-[38px]">{person.name}</h1>
            {subtitle && <p className="mt-1 text-base text-[#606574] sm:text-lg">{subtitle}</p>}
            {person.xHandle && (
              <a
                href={`https://x.com/${person.xHandle}`}
                target="_blank"
                rel="noreferrer"
                className="mt-1 inline-block text-accent hover:underline"
              >
                @{person.xHandle}
              </a>
            )}
          </div>
          <FollowButton id={id} name={person.name} />
        </div>
        {!!sessions.length && (
          <section className="mt-10">
            <h2 className="mb-4 text-xl font-semibold tracking-tight">Sessions</h2>
            <ul className="divide-y divide-line overflow-hidden rounded-[14px] border border-line">
              {sessions.map((s) => (
                <li key={s.id} className="grid gap-3 p-5 sm:grid-cols-[130px_1fr_auto] sm:gap-6">
                  <div className="flex gap-2 text-sm text-[#686c79] sm:block">
                    <div>{date.format(new Date(s.at))}</div>
                    <div>{clock.format(new Date(s.at))} UTC</div>
                  </div>
                  <div>
                    <a
                      className="text-sm font-medium text-accent hover:underline"
                      href={s.quotes[0].url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {s.title} ↗
                    </a>
                    <p className="mt-1 line-clamp-2 font-medium">{s.quotes[0].claim.statement}</p>
                    <p className="mt-1 text-sm text-[#686c79]">
                      {s.quotes.length} tracked claim{s.quotes.length === 1 ? "" : "s"}
                    </p>
                  </div>
                  <Link
                    className="self-center justify-self-start rounded-lg border border-line px-3 py-2 text-sm font-medium hover:border-accent hover:text-accent"
                    href={sessionHref(s.id)}
                  >
                    View details ›
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section id="claims" className="mt-11 scroll-mt-32">
          <h2 className="text-xl font-semibold tracking-tight">Tracked claims</h2>
          <nav aria-label="Tracked claims" className="mb-6 mt-3 flex flex-wrap gap-x-6 border-b border-line">
            {tabs.map((t) => (
              <Link
                key={t.id}
                href={t.href}
                aria-current={(selected?.id ?? tab) === t.id ? "page" : undefined}
                className="max-w-full border-b-2 border-transparent py-3 wrap-anywhere text-[15px] font-medium text-[#686c79] hover:text-ink aria-[current=page]:border-accent aria-[current=page]:text-accent"
              >
                {t.label}
              </Link>
            ))}
          </nav>
          {about && hasAbout(person) && (
            <div className="mb-6">
              <EntityAbout entity={person} />
            </div>
          )}
          {about && <h3 className="mb-4 font-semibold">What others said about {person.name}</h3>}
          <div className="space-y-4">
            {claims.map((claim) => (
              <Claim key={claim.id} claim={claim} person={about ? null : person} subtitle={subtitle} />
            ))}
          </div>
          {!claims.length && <p className="text-ink-soft">{about ? "No mentions yet." : "No claims in this view."}</p>}
          {cursor && (
            <Link
              href={`${base}?${new URLSearchParams({ tab, cursor })}#claims`}
              className="mt-6 block font-medium text-accent"
            >
              Earlier statements →
            </Link>
          )}
        </section>
      </div>
    </div>
  );
}

function Claim({
  claim,
  person,
  subtitle,
}: {
  claim: ClaimView;
  person: { id: string; name: string; image: string | null } | null;
  subtitle?: string | null;
}) {
  // Others' claims about this person: an org or an unresolved name still says who spoke.
  const voice = person?.id ?? claim.speakers.find((s) => s.entity_id?.startsWith("p:"))?.entity_id ?? claim.speakers[0]?.entity_id;
  const post = voicePost(claim, voice ?? undefined);
  const named = person ? null : claim.speakers[0];
  const speaker = person ?? post?.person ?? (named && { ...named, id: null });
  const role = person ? subtitle : post?.person.headline;
  const tone = claim.kind === "opinion" ? "text-amber-800" : claim.kind === "prediction" ? "text-violet-700" : "text-slate-600";
  return (
    <article className="rounded-[14px] border border-[#dedfe5] bg-[#fcfcfd] p-5 sm:p-6">
      {speaker && (
        <div className="flex items-center gap-3">
          <Portrait person={speaker} size="small" />
          <div>
            {speaker.id ? (
              <Link href={entityHref({ id: speaker.id, type: idType(speaker.id) })} className="font-semibold hover:underline">
                {speaker.name}
              </Link>
            ) : (
              <span className="font-semibold">{speaker.name}</span>
            )}
            {role && <p className="text-sm text-[#686c79]">{role}</p>}
          </div>
        </div>
      )}
      <Link
        href={`/claims/${claim.id}`}
        className="mt-4 block text-[17px] leading-[1.45] tracking-[-0.01em] hover:underline sm:text-[19px]"
      >
        {claim.statement}
      </Link>
      {post?.quote && (
        <blockquote className="mt-3 border-l-[3px] border-[#dcdfe8] pl-3 text-base leading-relaxed text-[#606574]">
          “{post.quote}”
        </blockquote>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-[#606574]">
        <span className={`flex items-center gap-1.5 font-medium ${tone}`}>
          <span className="size-1.5 rounded-full bg-current" />
          {kindLabel(claim)}
        </span>
        <PostTime at={post?.at ?? claim.first_said_at} />
        {post ? <Source post={post} /> : <Link href={`/claims/${claim.id}`}>View evidence →</Link>}
      </div>
    </article>
  );
}
