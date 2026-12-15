"use client";

import { useState, type ReactNode } from "react";

type Entry = { id: string; name: string; content: ReactNode };

/** Pinned entries stay in the list, first, in selection order. The parent resets the selection when the comparison changes. */
export function ComparePeople({ entries }: { entries: Entry[] }) {
  const [pinned, setPinned] = useState<string[]>([]);
  const selected = pinned.flatMap((id) => entries.find((e) => e.id === id) ?? []);
  const ordered = [...selected, ...entries.filter((entry) => !pinned.includes(entry.id))];
  return (
    <>
      {entries.length > 1 && (
        <div className={`mb-2 flex flex-wrap justify-between gap-2 text-[13px] text-ink-soft ${selected.length ? "" : "sr-only"}`}>
          <span role="status">{selected.length === 0 ? "Pin two people to compare their views." : selected.length === 1 ? `${selected[0].name} pinned. Choose one more person.` : "Two people pinned"}</span>
          {selected.length > 0 && <button type="button" className="cursor-pointer font-medium text-accent hover:underline" onClick={() => setPinned([])}>Clear pins</button>}
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        {ordered.map(({ id, name, content }) => {
          const on = pinned.includes(id);
          return (
            <article key={id} className={`relative flex min-w-0 flex-col rounded-xl border p-4 ${on ? "border-accent/50 bg-accent-chip" : "border-line bg-bg"}`}>
              {content}
              {entries.length > 1 && (
                <button
                  type="button"
                  aria-pressed={on}
                  aria-label={`${on ? "Unpin" : "Pin"} ${name}`}
                  disabled={!on && selected.length >= 2}
                  onClick={() => {
                    setPinned(on ? pinned.filter((item) => item !== id) : [...pinned, id]);
                    if (!on) document.getElementById("voices")?.scrollIntoView({ block: "start" });
                  }}
                  className="absolute top-3 right-3 min-h-8 cursor-pointer rounded-md px-2 text-[13px] font-medium text-ink-soft hover:bg-surface hover:text-accent aria-pressed:text-accent disabled:cursor-default disabled:opacity-45"
                >
                  {on ? "Unpin" : "Pin"}
                </button>
              )}
            </article>
          );
        })}
      </div>
    </>
  );
}
