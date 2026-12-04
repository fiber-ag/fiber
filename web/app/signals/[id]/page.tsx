import Link from "next/link";
import { notFound } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { Roles } from "@/components/Roles";
import { SignalCard } from "@/components/SignalCard";
import { ENTITY_TYPE_LABEL, entityHref } from "@/lib/format";
import { getSignal } from "@/lib/queries";

export const dynamic = "force-dynamic";

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";

export default async function SignalPage({ params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const detail = Number.isSafeInteger(id) ? await getSignal(id) : null;
  if (!detail) notFound();
  const { signal: s, article: a, siblings } = detail;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0 space-y-6">
        <SignalCard signal={s} detailed />

        <section className="rounded-xl border border-line bg-surface p-5">
          <h2 className="text-[13px] font-semibold uppercase tracking-wider text-ink-faint">
            {s.source.kind === "stream" ? "Broadcast" : "Article"}
          </h2>
          <a href={s.watch?.href ?? a.url} target="_blank" rel="noreferrer" className="mt-2 block text-lg font-semibold leading-snug hover:text-accent">
            {a.title}
          </a>
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px]">
            <dt className="text-ink-faint">Source</dt>
            <dd>{a.source.name}</dd>
            {a.publishedAt && (
              <>
                <dt className="text-ink-faint">Published</dt>
                <dd>
                  <time dateTime={a.publishedAt}>{when(a.publishedAt)}</time>
                </dd>
              </>
            )}
            <dt className="text-ink-faint">Ingested</dt>
            <dd>
              <time dateTime={a.ingestedAt}>{when(a.ingestedAt)}</time>
            </dd>
            <dt className="text-ink-faint">Link</dt>
            <dd className="min-w-0 truncate">
              <a href={a.url} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                {a.url}
              </a>
            </dd>
          </dl>
          {a.excerpt && <p className="mt-4 border-t border-line pt-4 text-[14px] leading-relaxed text-ink-soft">{a.excerpt}</p>}
        </section>

        <section className="space-y-3">
          <h2 className="text-[13px] font-semibold uppercase tracking-wider text-ink-faint">
            {siblings.length ? `${siblings.length} more claim${siblings.length === 1 ? "" : "s"} from this ${s.source.kind === "stream" ? "broadcast" : "article"}` : "No other claims from this source"}
          </h2>
          {siblings.map((x) => (
            <SignalCard key={x.id} signal={x} />
          ))}
        </section>
      </div>

      <aside className="space-y-3">
        <h2 className="text-[13px] font-semibold uppercase tracking-wider text-ink-faint">In this claim</h2>
        {s.entities.length === 0 && <p className="text-[14px] text-ink-soft">No tagged entities.</p>}
        {s.entities.map((e) => (
          <Link key={e.id} href={entityHref(e)} className="flex items-center gap-3 rounded-xl border border-line bg-surface p-3 hover:border-ink-faint">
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
  );
}
