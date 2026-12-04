import Link from "next/link";
import type { Panels as PanelData, Split } from "@/lib/panels";
import type { PanelWindow } from "@/lib/queries";

const WINDOW_LABEL: Record<PanelWindow, string> = { 1: "24 h", 7: "7 d", 30: "30 d" };

function Bar({ s }: { s: Split }) {
  const pct = (n: number) => `${(100 * n) / s.count}%`;
  return (
    <span className="flex h-1.5 w-full overflow-hidden rounded-full bg-sunk" aria-hidden="true">
      <span className="bg-bull" style={{ width: pct(s.bullish) }} />
      <span className="bg-bear" style={{ width: pct(s.bearish) }} />
      <span className="bg-ink-faint opacity-50" style={{ width: pct(s.neutral) }} />
    </span>
  );
}

function Row({ href, on, name, s, top, topLabel }: { href: string; on: boolean; name: string; s: Split; top: string[]; topLabel: string }) {
  return (
    <li>
      <Link
        href={href}
        scroll={false}
        aria-current={on ? "true" : undefined}
        className={`block rounded-lg px-2 py-2 hover:bg-sunk ${on ? "bg-accent-chip" : ""}`}
      >
        <span className="flex items-baseline gap-2">
          <span className={`min-w-0 flex-1 truncate text-[14px] font-semibold ${on ? "text-accent" : ""}`}>{name}</span>
          <span className="shrink-0 text-[12px] tabular-nums text-ink-faint">
            <span className="text-bull" title="bullish">▲{s.bullish}</span> <span className="text-bear" title="bearish">▼{s.bearish}</span>{" "}
            <span title="neutral">●{s.neutral}</span>
          </span>
          <span className="w-7 shrink-0 text-right text-[13px] font-semibold tabular-nums">{s.count}</span>
        </span>
        <span className="mt-1.5 block">
          <Bar s={s} />
        </span>
        {top.length > 0 && (
          <span className="mt-1 block truncate text-[12px] text-ink-faint">
            {topLabel}: {top.join(", ")}
          </span>
        )}
      </Link>
    </li>
  );
}

type Props = {
  data: PanelData;
  window: PanelWindow;
  windowHref: (w: PanelWindow) => string;
  pick: (param: "entity" | "speaker" | "voice", value: string) => { href: string; on: boolean };
};

/** TOPICS and SPEAKERS for the current filters; each row narrows the feed to that topic or speaker. */
export function Panels({ data, window: w, windowHref, pick }: Props) {
  const head = (title: string) => (
    <div className="flex items-center gap-2 px-2">
      <h3 className="text-[12px] font-semibold tracking-wider text-ink-faint uppercase">{title}</h3>
      <span className="ml-auto flex gap-1">
        {([1, 7, 30] as const).map((x) => (
          <Link
            key={x}
            href={windowHref(x)}
            scroll={false}
            aria-current={x === w ? "true" : undefined}
            className={`rounded-md px-1.5 py-px text-[12px] ${x === w ? "bg-sunk font-medium text-ink" : "text-ink-faint hover:text-ink"}`}
          >
            {WINDOW_LABEL[x]}
          </Link>
        ))}
      </span>
    </div>
  );
  const empty = <p className="px-2 py-3 text-[13px] text-ink-faint">Nothing in this window.</p>;

  return (
    <div className="grid gap-4 md:grid-cols-2" data-panels>
      <section className="min-w-0 rounded-xl border border-line bg-surface p-3" aria-label="Topics">
        {head("Topics")}
        {data.topics.length === 0 ? empty : (
          <ol className="mt-2 space-y-0.5">
            {data.topics.map((t) => (
              <Row key={t.id} {...pick("entity", t.id)} name={t.name} s={t} top={t.top} topLabel="Speakers" />
            ))}
          </ol>
        )}
      </section>
      <section className="min-w-0 rounded-xl border border-line bg-surface p-3" aria-label="Speakers">
        {head("Speakers")}
        {data.speakers.length === 0 ? empty : (
          <ol className="mt-2 space-y-0.5">
            {data.speakers.map((r) => (
              <Row key={`${r.param}:${r.value}`} {...pick(r.param, r.value)} name={r.name} s={r} top={r.top} topLabel="Topics" />
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
