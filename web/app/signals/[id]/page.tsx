import { Page } from "@/components/Page";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { ClaimItem } from "@/components/ClaimItem";
import { Roles } from "@/components/Roles";
import { SignalCard } from "@/components/SignalCard";
import { StoryImage } from "@/components/StoryImage";
import { ENTITY_TYPE_LABEL, entityHref, formatClock } from "@/lib/format";
import { isPublicDomain, markQuote, passage, quoteParagraph } from "@/lib/passage";
import { getSignal } from "@/lib/queries";
import type { SignalDetail } from "@/lib/types";

export const dynamic = "force-dynamic";

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";

function Heading({ children }: { children: React.ReactNode }) {
  return <h2 className="text-[11px] font-semibold tracking-wider text-ink-faint uppercase">{children}</h2>;
}

/** A paragraph with the claim's quote marked when it appears verbatim. */
function Quoted({ text, quote }: { text: string; quote: string }) {
  return (
    <>
      {markQuote(text, quote).map((part, i) =>
        part.mark ? (
          <mark key={i} className="rounded-sm bg-accent-chip px-0.5 text-ink">
            {part.text}
          </mark>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  );
}

/** For a broadcast: the video cued to the claim, and the conversation around it with the quoting turn picked out. */
function Moment({ moment: m, quote }: { moment: NonNullable<SignalDetail["moment"]>; quote: string }) {
  const hit = quoteParagraph(
    m.turns.map((t) => t.text),
    quote,
  );
  return (
    <section className="space-y-4">
      <Heading>Where it was said</Heading>
      <div className="aspect-video overflow-hidden rounded-lg border border-line bg-sunk">
        <iframe
          className="size-full"
          src={`https://www.youtube-nocookie.com/embed/${m.videoId}?start=${Math.max(0, Math.floor(m.start) - 5)}`}
          title="Broadcast at the moment of the claim"
          allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowFullScreen
        />
      </div>
      {m.turns.length > 0 && (
        <ol className="space-y-3">
          {m.turns.map((t, i) => (
            <li
              key={`${t.t0}-${i}`}
              className={`grid grid-cols-[3.5rem_minmax(0,1fr)] gap-3 rounded-md px-2 py-1.5 text-[14px] leading-relaxed ${i === hit ? "bg-accent-chip" : ""}`}
            >
              <span className="pt-0.5 text-[12px] text-ink-faint tabular-nums">{formatClock(t.t0)}</span>
              <span>
                <span className="font-semibold text-ink">{t.name ?? t.speaker ?? "Speaker"}</span>
                <span className="text-ink-faint"> · </span>
                <span className={i === hit ? "text-ink" : "text-ink-soft"}>{i === hit ? <Quoted text={t.text} quote={quote} /> : t.text}</span>
              </span>
            </li>
          ))}
        </ol>
      )}
      <p className="text-[12px] text-ink-faint">Transcript by Fiber&apos;s speech recognition; names come from how speakers were introduced on air.</p>
    </section>
  );
}

/** For an article: its picture, then the passage the quote came from (all of it for public-domain releases). */
function FromArticle({ article: a, quote }: { article: SignalDetail["article"]; quote: string }) {
  const full = isPublicDomain(a.url);
  const p = a.text ? passage(a.text, quote, { full }) : null;
  return (
    <section className="space-y-4">
      <Heading>From the article</Heading>
      {a.image && <StoryImage src={a.image} className="aspect-[16/9]" />}
      <div>
        <a href={a.url} target="_blank" rel="noreferrer" className="block text-[18px] leading-snug font-semibold text-ink hover:text-accent">
          {a.title}
        </a>
        <p className="mt-1 text-[12px] text-ink-faint">
          {a.source.name}
          {a.publishedAt && (
            <>
              {" · "}
              <time dateTime={a.publishedAt}>{when(a.publishedAt)}</time>
            </>
          )}
        </p>
      </div>
      {p ? (
        <div className="space-y-4 text-[15px] leading-relaxed text-ink-soft">
          {!p.complete && p.hit !== null && <p className="text-[12px] text-ink-faint">…</p>}
          {p.paragraphs.map((text, i) => (
            <p key={i} className={i === p.hit ? "border-l-2 border-accent pl-3 text-ink" : ""}>
              {i === p.hit ? <Quoted text={text} quote={quote} /> : text}
            </p>
          ))}
          {!p.complete && <p className="text-[12px] text-ink-faint">…</p>}
        </div>
      ) : (
        a.excerpt && <p className="text-[15px] leading-relaxed text-ink-soft">{a.excerpt}</p>
      )}
      <a href={a.url} target="_blank" rel="noreferrer" className="inline-block text-[13px] font-medium text-accent hover:underline">
        {full ? `Original release on ${a.source.name}` : `Read the full article on ${a.source.name}`} ↗
      </a>
      {!full && p && <p className="text-[12px] text-ink-faint">The passage around the quote, shown so the claim can be checked; the article belongs to {a.source.name}.</p>}
    </section>
  );
}

export default async function SignalPage({ params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const detail = Number.isSafeInteger(id) ? await getSignal(id) : null;
  if (!detail) notFound();
  const { signal: s, article: a, moment, siblings } = detail;
  const stream = s.source.kind === "stream";

  return (
    <Page>
    <div className="mx-auto grid max-w-6xl gap-10 lg:grid-cols-[minmax(0,1fr)_300px]">
      <div className="min-w-0 space-y-10">
        <Link href="/topics" className="text-sm text-accent hover:underline">← Stories</Link>
        {stream && moment ? <Moment moment={moment} quote={s.quote} /> : !stream && <FromArticle article={a} quote={s.quote} />}
        <SignalCard signal={s} detailed />

        {siblings.length > 0 && (
          <section>
            <Heading>
              {siblings.length} more claim{siblings.length === 1 ? "" : "s"} from this {stream ? "broadcast" : "article"}
            </Heading>
            <div className="space-y-3">
              {siblings.map((x) => (
                <ClaimItem key={x.id} signal={x} />
              ))}
            </div>
          </section>
        )}
      </div>

      <aside className="space-y-3">
        <Heading>In this claim</Heading>
        {s.entities.length === 0 && <p className="text-[14px] text-ink-soft">No tagged entities.</p>}
        {s.entities.map((e) => (
          <Link key={e.id} href={e.type === "person" ? entityHref(e) : `/topics/${encodeURIComponent(e.id)}`} className="flex items-center gap-3 rounded-lg border border-line p-3 hover:border-ink-faint">
            <Avatar name={e.name} image={e.image} person={e.type === "person"} />
            <div className="min-w-0">
              <div className="truncate text-[15px] font-semibold">{e.name}</div>
              <Roles roles={e.roles.slice(0, 2)} fallback={e.headline ?? ENTITY_TYPE_LABEL[e.type]} className="mt-0.5 line-clamp-2 text-[12px]" />
              <div className="text-[12px] text-ink-faint">{e.role === "subject" ? "Subject" : "Mentioned"}</div>
            </div>
          </Link>
        ))}
      </aside>
    </div>
    </Page>
  );
}
