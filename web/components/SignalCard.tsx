"use client";

import Link from "next/link";
import { useState } from "react";
import { Avatar } from "./Avatar";
import { Evidence, EvidenceText } from "./Evidence";
import { MarketTags } from "./MarketTags";
import { MoveStrip } from "./MoveStrip";
import { KIND_LABEL, entityHref, formatAgo, idType } from "@/lib/format";
import { LABEL_BUTTONS, LABEL_KEYS, labelKey, type Label, type LabelKey } from "@/lib/labels";
import type { SignalView } from "@/lib/types";

export const LABELS_EVENT = "fiber:labels";

const STATUS_TAG = { unverified: "Unverified", duplicate: "Duplicate" } as const;

/** `detailed` is the claim page: speaker evidence is spelled out instead of sitting behind a tooltip. */
export function SignalCard({ signal: s, fresh = false, detailed = false }: { signal: SignalView; fresh?: boolean; detailed?: boolean }) {
  const [label, setLabel] = useState<Label | null>(s.label);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const current = labelKey(label);
  const dim = s.status !== "ok";

  async function save(key: LabelKey) {
    const before = label;
    setLabel(LABEL_KEYS[key]);
    setSaving(true);
    setFailed(false);
    try {
      const res = await fetch("/api/labels", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signalId: s.id, key }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const out: { label: Label; total: number } = await res.json();
      setLabel(out.label);
      window.dispatchEvent(new CustomEvent(LABELS_EVENT, { detail: out.total }));
    } catch {
      setLabel(before);
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey || saving) return;
    const t = e.target as HTMLElement;
    if (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName)) return;
    if (Object.hasOwn(LABEL_KEYS, e.key)) {
      e.preventDefault();
      void save(e.key as LabelKey);
    }
  }

  const prefix = s.speaker.said && s.attribution ? (s.attribution === "reported" ? "reported by" : "said by") : null;

  return (
    <article
      tabIndex={0}
      onKeyDown={onKeyDown}
      aria-label={`Claim: ${s.statement}`}
      className={`rounded-xl border border-line bg-bg p-5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${fresh ? "flash" : ""}`}
      data-signal={s.id}
      data-status={s.status}
    >
      <div className={dim ? "opacity-60" : undefined}>
        <header className="relative flex items-start gap-3">
          <Avatar
            name={s.speaker.name}
            image={s.speaker.image}
            fallback={s.speaker.avatar}
            person={!s.speaker.entityId || idType(s.speaker.entityId) === "person"}
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              {prefix && <span className="shrink-0 text-[13px] text-ink-faint">{prefix}</span>}
              {s.speaker.entityId ? (
                <Link href={entityHref({ id: s.speaker.entityId, type: idType(s.speaker.entityId) })} className="truncate text-[15px] font-semibold hover:text-accent">
                  {s.speaker.name}
                </Link>
              ) : (
                <span className="truncate text-[15px] font-semibold">{s.speaker.name}</span>
              )}
              {s.speaker.evidence && !detailed && <Evidence evidence={s.speaker.evidence} role={s.speaker.role} />}
            </div>
            <div className="truncate text-[13px] text-ink-soft">{s.speaker.detail}</div>
          </div>
          <time dateTime={s.at} title={new Date(s.at).toUTCString()} className="shrink-0 text-[13px] text-ink-faint" suppressHydrationWarning>
            {formatAgo(s.at, Date.now())}
          </time>
        </header>

        {detailed && s.speaker.evidence && (
          <p className="mt-3 rounded-lg bg-sunk px-3 py-2 text-[13px] text-ink-soft">
            <EvidenceText evidence={s.speaker.evidence} role={s.speaker.role} />
          </p>
        )}

        {dim && (
          <p className="mt-3 flex flex-wrap items-center gap-2 text-[13px]">
            <span className="rounded-sm bg-sunk px-1.5 py-px text-[11px] font-bold tracking-wider text-ink-soft uppercase">{STATUS_TAG[s.status as keyof typeof STATUS_TAG]}</span>
            {s.status === "unverified" && <span className="text-ink-soft">quote not found in source</span>}
          </p>
        )}

        <Link href={`/signals/${s.id}`} className="mt-3 block text-[17px] font-medium leading-snug hover:text-accent">
          {s.statement}
        </Link>

        {s.quote && (
          <blockquote className="mt-3 border-l-2 border-line pl-3 text-ink-soft">
            {"“"}
            {s.quote}
            {"”"}
          </blockquote>
        )}

        <MarketTags markets={s.markets} />
        <MoveStrip moves={s.moves} />

        <footer className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px]">
          <span className="inline-flex items-center gap-1.5 font-semibold" style={{ color: `var(--kind-${s.kind})` }}>
            <span className="size-1.5 rounded-full bg-current" />
            {KIND_LABEL[s.kind]}
          </span>
          {s.major && <span className="rounded-sm bg-accent-chip px-1.5 py-px text-[11px] font-bold tracking-wider text-accent">MAJOR</span>}
          {s.attribution && (
            <span
              className="rounded-sm border border-line px-1.5 py-px text-[11px] font-semibold text-ink-soft"
              title={s.attribution === "primary" ? "Said in the speaker's own voice" : "Relayed by someone other than the party who said it"}
            >
              {s.attribution === "primary" ? "Primary" : "Reported"}
            </span>
          )}
          {s.polarity === "bullish" && <span className="font-medium text-bull">▲ Bullish</span>}
          {s.polarity === "bearish" && <span className="font-medium text-bear">▼ Bearish</span>}
          {s.entities.map((e) => (
            <Link
              key={e.id}
              href={entityHref(e)}
              className="rounded-full border border-line px-2 py-px text-ink-soft hover:border-accent hover:text-accent"
            >
              {e.name}
            </Link>
          ))}
          <span className="ml-auto flex min-w-0 items-center gap-3">
            {s.watch && (
              <a href={s.watch.href} target="_blank" rel="noreferrer" className="shrink-0 font-medium text-accent hover:underline">
                Watch at {s.watch.clock}
              </a>
            )}
            {s.source.kind !== "stream" && (
              <a href={s.url} target="_blank" rel="noreferrer" className="max-w-[22rem] truncate text-ink-faint hover:text-ink" title={s.title}>
                {s.source.name}: {s.title}
              </a>
            )}
          </span>
        </footer>

        {s.alsoReportedBy.length > 0 && (
          <p className="mt-2 text-[13px] text-ink-faint">
            Also reported by:{" "}
            {s.alsoReportedBy.map((r, n) => (
              <span key={r.url}>
                {n > 0 && ", "}
                <a href={r.url} target="_blank" rel="noreferrer" className="text-ink-soft hover:text-accent hover:underline">
                  {r.name}
                </a>
              </span>
            ))}
          </p>
        )}
      </div>

      {!detailed && <div className="mt-3 flex items-center gap-1.5 border-t border-line pt-3" role="group" aria-label="Label this claim (keys y, n, m, d)">
        {LABEL_BUTTONS.map((b) => (
          <button
            key={b.key}
            type="button"
            onClick={() => save(b.key)}
            disabled={saving}
            aria-pressed={current === b.key}
            aria-keyshortcuts={b.key}
            title={`${b.title} (${b.key})`}
            className={`inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-md border px-1.5 text-[13px] font-medium disabled:opacity-60 ${
              current === b.key ? "border-accent bg-accent-chip text-accent" : "border-line text-ink-faint hover:border-ink-faint hover:text-ink"
            }`}
          >
            <span aria-hidden="true">{b.glyph}</span>
            <span className="sr-only sm:not-sr-only sm:text-[12px]">{b.title}</span>
          </button>
        ))}
        <span className="ml-auto text-[12px] text-ink-faint" aria-live="polite">
          {failed ? <span className="text-bear">Label not saved</span> : current ? "Labelled" : "Unlabelled"}
        </span>
      </div>}
    </article>
  );
}
